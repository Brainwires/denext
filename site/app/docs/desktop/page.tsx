import { Callout, Code, DocsShell } from "../../../components/ui.tsx";

export const metadata = {
  title: "Desktop apps",
  description:
    "Ship a denext app as a native desktop app (a signed/notarized macOS .app with a .dmg or .pkg, Linux .deb/.rpm/AppImage, a Windows .msi) with the denext desktop command: live reload in the window, native capabilities, OS sign-in sessions, and signed full-app and UI self-updates. iOS/Android is on the Mobile (Capacitor) page.",
};

export default function Desktop() {
  return (
    <DocsShell
      active="desktop"
      title="Desktop apps"
      lead="denext exports a self-contained static app, and deno desktop wraps it in a native window and compiles it to a single binary. The denext desktop verb drives it — run to open a dev window, build to export, and package to produce the app and its installers: a macOS .app (code-signed and, with a Developer ID identity and notarytool credentials, notarized + stapled) with a .dmg and optionally a .pkg; a Linux .tar.gz and .deb, plus an .rpm or an AppImage on request; a Windows .msi (Authenticode-signed when DENEXT_WINDOWS_CERT is set) or .zip. The same export ships to iOS and Android in a Capacitor shell: see Mobile (Capacitor)."
    >
      <h2>The desktop target</h2>
      <p>
        Scaffold with the desktop target (<code>denext create --desktop</code>, or add it to an
        existing project) and you get a <code>desktop.ts</code> entry, a <code>desktop</code>{" "}
        block in <code>deno.json</code> (the app name and identifier), a{" "}
        <code>denext.config.ts</code> (its <code>desktop.capabilities</code>{" "}
        is the native allowlist), an <code>icons/</code>{" "}
        folder, and the packaging scripts (<code>scripts/package-macos.ts</code>,{" "}
        <code>scripts/package-linux.ts</code> and{" "}
        <code>scripts/package-windows.ts</code>). Drive it all with the <code>denext desktop</code>
        {" "}
        verb:
      </p>
      <ul>
        <li>
          <code>denext desktop run</code> — export, build the app with <code>deno desktop</code>
          {" "}
          into a temporary directory (never the project folder) with the same least-privilege
          permissions the packaging scripts derive from{" "}
          <code>desktop.capabilities</code>, then open it and stream its output until it quits
          (<kbd>Ctrl-C</kbd> quits it too). On macOS it launches the{" "}
          <code>.app</code>&apos;s executable directly so the output reaches your terminal. A bare
          {" "}
          <code>deno desktop desktop.ts</code>{" "}
          only compiles: it writes a bundle into the current folder, opens no window, and that build
          has no permissions.
        </li>
        <li>
          <code>denext desktop build</code> — export the app to <code>out/</code>{" "}
          (what the window serves).
        </li>
        <li>
          <code>--entry app/desktop.ts</code> (<code>run</code>, <code>dev</code>,{" "}
          <code>build</code>) uses another entry. <code>runDesktop</code> serves{" "}
          <code>out</code>, or its <code>outDir</code>, from the entry&apos;s folder, so{" "}
          <code>run</code> and <code>build</code>{" "}
          export there (<code>app/out/</code>, or the entry&apos;s literal <code>outDir: "…"</code>
          {" "}
          resolved from its folder; a root <code>desktop.ts</code> with <code>outDir: "ui"</code>
          {" "}
          exports to <code>ui/</code>) and <code>run</code> embeds that folder. A folder other than
          {" "}
          <code>out/</code> gets a <code>.gitignore</code> of{" "}
          <code>*</code>, and one that holds files but is not a denext export is refused, never
          replaced. The packaging scripts always compile the root <code>desktop.ts</code>{" "}
          and export to and embed <code>out/</code>: <code>denext desktop package</code> and{" "}
          <code>denext doctor</code> warn when <code>desktop.ts</code> passes another{" "}
          <code>outDir</code>.
        </li>
        <li>
          <code>denext desktop package</code> — build the app and its{" "}
          <a href="#desktop-installers">installers</a> for the host OS;{" "}
          <code>--target-os linux</code> or <code>windows</code>{" "}
          cross-builds those from any OS (a macOS app packages on a Mac). It runs the matching{" "}
          <code>scripts/package-*.ts</code>: export, build (embedding <code>out/</code>), sign (
          <code>codesign</code> on macOS, Authenticode where <code>signtool</code>{" "}
          runs) and wrap the installers, into <code>dist/</code>.
        </li>
        <li>
          <code>denext desktop doctor</code>{" "}
          — check the pinned runtime and, on Linux, what the session provides (tray host, keyring,
          portals), with a fix for each gap (see{" "}
          <a href="#desktop-linux-session">What the session provides</a>).
        </li>
      </ul>
      <p>
        The scaffolded <code>denext task desktop</code> / <code>denext task desktop:package</code>
        {" "}
        (and <code>desktop:package:linux</code> /{" "}
        <code>desktop:package:windows</code>) tasks run the verbs above (<code>
          denext desktop run
        </code>, <code>denext desktop package</code> with <code>--target-os</code>), so a plain{" "}
        <code>deno task</code>{" "}
        runs them on denext's runtime too; arguments after a packaging task reach its script (<code>
          denext task desktop:package --arch universal
        </code>).
      </p>
      <p>
        The generated <code>desktop.ts</code>{" "}
        is a thin call to denext's desktop runtime — the serve + window plumbing lives in{" "}
        <code>denext/desktop</code>, so a fix reaches every app:
      </p>
      <Code lang="tsx">
        {`import config from "./.deno-desktop/config.json" with { type: "json" };
import { resolveDesktopCapabilities, runDesktop } from "denext/desktop";

await runDesktop({
  importMetaUrl: import.meta.url,
  // the enabled native capabilities (desktop.capabilities) and spa.proxy
  ...(await resolveDesktopCapabilities(config, { base: import.meta.url })),
});`}
      </Code>
      <p>
        The entry reads <code>.deno-desktop/config.json</code>, not{" "}
        <code>denext.config.ts</code>: the part of the config the app uses at runtime (the{" "}
        <code>desktop</code> section and <code>spa.proxy</code>), which every export{" "}
        (<code>denext export</code>, <code>denext desktop build</code>),{" "}
        <code>denext desktop run</code> / <code>dev</code>{" "}
        and the package scripts rewrite from the config whenever the entry imports it{" "}
        (<code>denext build</code> does not: export after editing the config).{" "}
        <code>deno desktop</code>{" "}
        compiles the entry&apos;s imports into the app, so importing the config module would ship
        every plugin it imports (and their build toolchain) too. An entry that still imports{" "}
        <code>./denext.config.ts</code>{" "}
        also works but ships the build-only code; the JSON leaves it out.{" "}
        <code>resolveDesktopCapabilities</code> also returns <code>spa.proxy</code> as{" "}
        <code>proxy</code>, so the spread reverse-proxies a backend when the config sets one.{" "}
        <code>denext migrate --desktop</code> writes the same entry. An entry without the{" "}
        <code>resolveDesktopCapabilities</code> spread gets no capabilities: every one answers{" "}
        <code>unavailable</code>{" "}
        and the page keeps its web path; add the spread to serve the ones you enable.
      </p>
      <p>
        <code>runDesktop</code> resolves once the server is up to{" "}
        <code>{"{ window, trust, emit, sidecar }"}</code> (<code>sidecar(name)</code> controls a
        {" "}
        <a href="#desktop-sidecars">sidecar</a>): <code>window</code> is the adopted{" "}
        <code>Deno.BrowserWindow</code> (<code>undefined</code> outside the desktop runtime),{" "}
        <code>trust</code> is the world the gates enforce (<code>memory</code>{" "}
        at the app origin in packaged apps on denext&apos;s runtime, or <code>loopback</code>{" "}
        during dev; see <a href="#desktop-security">Security model</a>), and{" "}
        <code>emit(cap, event, data)</code> pushes an event to the page, where{" "}
        <code>onDesktopEvent(cap, event, handler)</code> from <code>denext/desktop/client</code>
        {" "}
        receives it (a fourth argument,{" "}
        <code>{"{ window: id }"}</code>, sends it to one window). An extension module emits through
        its own <code>setup</code>{" "}
        host instead (<a href="#desktop-extension-events">below</a>). An event emitted before the
        page subscribes is kept and delivered then:
      </p>
      <Code lang="ts">
        {`const { emit } = await runDesktop({
  importMetaUrl: import.meta.url,
  ...(await resolveDesktopCapabilities(config, { base: import.meta.url })),
});
watchScanner((id) => emit("scanner", "attached", { id })); // an OS event of your own

// in the page
import { onDesktopEvent } from "denext/desktop/client";
const stop = onDesktopEvent<{ id: string }>("scanner", "attached", ({ id }) => refresh(id));`}
      </Code>
      <p id="desktop-event-retain">
        Keeping an event for a later page is right for state and for what launched the app (a deep
        link, an opened file), and wrong for a one-shot action: a menu click forwarded with{" "}
        <code>emit</code>{" "}
        would reach the page again after a reload, which then acts on it a second time. Pass{" "}
        <code>{"{ retain: false }"}</code> for those (with or without{" "}
        <code>window</code>): the pages live now receive it, and so does a live page whose event
        stream reconnects (<code>Last-Event-ID</code>), but a page that subscribes later, a reloaded
        one included, never does. An extension&apos;s <code>host.emit</code> and a handler&apos;s
        {" "}
        <code>ctx.emit</code>{" "}
        take the same option. denext&apos;s own events follow the same rule: menu, tray, Dock and
        context-menu clicks, shortcut presses, focus and blur, a close request, the windows opening
        and closing, and system-stats samples are for the live page only (a click waits for the page
        that is loaded when it happens, and is dropped when that page goes away); deep links, opened
        files, the notification click that launched the app, the window&apos;s state, display and
        title-bar changes, sidecar status and progress are retained.
      </p>
      <Code lang="ts">
        {`const app = await runDesktop({
  importMetaUrl: import.meta.url,
  onAppMenuItem: (id) => app.emit("qutty", "menu", { id }, { retain: false }),
});`}
      </Code>
      <Callout kind="note">
        <code>runDesktop</code> serves the static export (<code>/about</code> →{" "}
        <code>about/index.html</code> or <code>about.html</code>; any other path gets the root{" "}
        <code>index.html</code> as a history-API fallback) with <code>no-store</code>{" "}
        caching so a repackaged app never serves a stale bundle), optionally reverse-proxies a
        backend (<a href="/docs/spa">
          <code>spa.proxy</code>
        </a>), and quits the whole app when its window is closed (the macOS red button /{" "}
        <kbd>⌘W</kbd>). <code>deno desktop</code> only auto-exits when no windows are open{" "}
        <em>and</em>{" "}
        there are no live async tasks — and the server is always live — so the runtime adopts the
        window via <code>Deno.BrowserWindow</code> and calls <code>Deno.exit(0)</code> on its{" "}
        <code>close</code> event. Pass <code>onRequest</code>{" "}
        to intercept requests before the default serve/proxy.
      </Callout>
      <Callout kind="note">
        For a migrated SPA (Vite/CRA), package with the generated <code>denext task desktop</code>
        {" "}
        rather than a bare <code>deno desktop desktop.ts</code> — it bakes the required flags:{" "}
        <code>--include out</code>,{" "}
        <code>--allow-net=127.0.0.1,localhost --allow-read --allow-env</code>,{" "}
        <code>--exclude-unused-npm</code>, and (for a pnpm/yarn app pinning{" "}
        <code>nodeModulesDir: "manual"</code>) <code>--node-modules-dir=none</code>{" "}
        so the runtime's own npm dep resolves from Deno's global cache.{" "}
        <code>denext migrate --desktop</code> writes that task for you;{" "}
        <code>denext desktop run</code>, <code>dev</code> and <code>package</code>{" "}
        add the two resolution flags themselves. The bundle is named and identified from{" "}
        <code>desktop.app</code> in <code>denext.config.ts</code> (migrate sets <code>name</code>
        {" "}
        to the page title; add an <code>identifier</code>): <code>export</code> copies it into{" "}
        <code>deno.json</code>, which is where the task&apos;s <code>deno desktop</code> reads it.
      </Callout>
      <h3 id="desktop-app-identity">The app's name, identifier and icon</h3>
      <p>
        The package scripts name, identify and decorate the bundle from <code>desktop.app</code> in
        {" "}
        <code>denext.config.ts</code>, falling back to <code>deno.json</code>&apos;s{" "}
        <code>desktop.app</code> for anything it leaves out:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  desktop: {
    app: {
      name: "My App", // MyApp.app, the executable, the .desktop entry, the installers
      identifier: "com.example.myapp", // CFBundleIdentifier, the app's storage and keychain
      icons: {
        macos: "./icons/app.icns", // or a 1024² .png
        windows: "./icons/app.ico",
        linux: "./icons/app.png", // 512² or larger
      },
    },
  },
};`}
      </Code>
      <ul>
        <li>
          <code>deno desktop</code> reads the name and identifier from <code>deno.json</code>
          , so the scripts (and <code>denext desktop run</code> /{" "}
          <code>dev</code>) write the configured ones into <code>deno.json</code>&apos;s{" "}
          <code>desktop.app</code>{" "}
          before they build, keeping its comments and other keys, the same way they write{" "}
          <code>desktop.app.deepLinks</code>.
        </li>
        <li>
          The icon is passed as <code>deno desktop --icon</code> on all three OSes:{" "}
          <code>desktop.app.icons.&lt;macos|windows|linux&gt;</code>, else the same key in{" "}
          <code>deno.json</code>, else <code>icons/app.icns</code> / <code>icons/app.ico</code> /
          {" "}
          <code>icons/app.png</code>, else the <code>desktop-icon.png</code>{" "}
          an export composes, else one derived from the app&apos;s own icon, found the way{" "}
          <code>denext mobile assets</code>{" "}
          finds it (<code>mobile.icon</code>, the web manifest&apos;s largest icon, the
          apple-touch-icon, the largest PNG favicon): a Windows <code>.ico</code>{" "}
          (16 to 256 px), a 1024 px PNG on Apple&apos;s icon grid for macOS, a full-tile one for
          Linux, written to <code>.deno-desktop/</code>. Only an app with no icon at all gets{" "}
          <code>deno desktop</code>&apos;s generic one. A configured icon that does not exist fails
          the build.
        </li>
      </ul>
      <h3 id="desktop-backend">The window engine, per OS</h3>
      <p>
        <code>desktop.backend</code> picks the engine <code>deno desktop</code>{" "}
        builds the window with: <code>"webview"</code>{" "}
        (the default: the system WebView, WKWebView on macOS, WebView2 on Windows, WebKitGTK on
        Linux) or <code>"cef"</code> (Chromium, bundled with the app). In{" "}
        <code>denext.config.ts</code>{" "}
        it takes one engine for every target, or one per OS with the keys{" "}
        <code>desktop.installers</code> uses (<code>macos</code>, <code>windows</code>,{" "}
        <code>linux</code>, and <code>default</code>{" "}
        for an OS left out). An app that needs WebRTC on Linux, where no distribution builds
        WebKitGTK with it, ships Chromium there and the system WebView elsewhere:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  desktop: {
    backend: { linux: "cef" }, // macOS and Windows: "webview"
  },
};`}
      </Code>
      <ul>
        <li>
          Each build resolves it for its own target: the package scripts pass <code>--backend</code>
          {" "}
          to <code>deno desktop</code>{" "}
          for the OS they package, fetch that target&apos;s runtime flavour, and gate the CEF-only
          steps (the Windows CEF signature check and target note, the Linux packages&apos;
          dependencies) on it; <code>denext desktop run</code> and <code>dev</code>{" "}
          use the host&apos;s; <code>denext desktop doctor</code> and <code>denext doctor</code>
          {" "}
          check the host&apos;s (the Keychain cookie store, the CEF sandbox).
        </li>
        <li>
          deno.json&apos;s <code>desktop.backend</code>{" "}
          still works as one engine for every target, and is used when the config sets none.{" "}
          <code>deno desktop</code>{" "}
          reads that key itself and takes only a string there, so a per-OS object belongs in{" "}
          <code>denext.config.ts</code>; one in deno.json is refused with that fix.
        </li>
        <li>
          A <code>scripts/package-macos.ts</code> written before per-OS backends passes no{" "}
          <code>--backend</code>: both doctors flag it, and <code>denext desktop package</code>{" "}
          refuses to run it while the config gives macOS an engine other than deno.json&apos;s (it
          would fetch one engine&apos;s runtime and build the other). Regenerate it with{" "}
          <code>denext desktop package --regenerate-scripts</code>. The Linux and Windows builds
          read it through <code>denext/desktop</code>.
        </li>
      </ul>
      <h3 id="desktop-deno-flags">Extra deno desktop flags</h3>
      <p>
        A project that needs extra <code>deno desktop</code> flags to build at all lists them in
        {" "}
        <code>desktop.denoFlags</code>. <code>denext desktop run</code>,{" "}
        <code>denext desktop dev</code>{" "}
        and the package scripts pass them before the entry (the macOS script itself; the Linux and
        Windows builds read them through{" "}
        <code>denext/desktop</code>). npm resolution needs none of them: every desktop build
        (including pnpm workspace members with deno.json <code>nodeModulesDir: "manual"</code>{" "}
        and pure-Deno projects with build-time npm deps in <code>deno.lock</code>) passes{" "}
        <code>--node-modules-dir=none --exclude-unused-npm</code> already — along with{" "}
        <code>--exclude</code> for tests, fixtures, source maps and secrets inside <code>out/</code>
        {" "}
        and <code>compile.include</code> — so <code>deno desktop</code>{" "}
        resolves only reachable runtime npm packages from Deno&apos;s cache and never embeds unused
        {" "}
        <code>node_modules</code> or build-time dependencies. A flag the build does need goes here:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  desktop: {
    denoFlags: ["--unstable-sloppy-imports"],
  },
};`}
      </Code>
      <ul>
        <li>
          One flag per entry, <code>--flag</code> or <code>--flag=value</code>, from an allow-list:
          {" "}
          <code>--node-modules-dir</code>, <code>--node-modules-linker</code>,{" "}
          <code>--exclude-unused-npm</code>, <code>--no-check</code>, <code>--check</code>,{" "}
          <code>--no-lock</code>, <code>--lock</code>, <code>--frozen-lockfile</code>,{" "}
          <code>--cached-only</code>, <code>--no-remote</code>, <code>--no-npm</code>,{" "}
          <code>--no-code-cache</code>, <code>--conditions</code> and <code>--unstable-*</code>.
        </li>
        <li>
          Permission flags (<code>-A</code>, <code>--allow-*</code>,{" "}
          <code>--deny-*</code>, …) are refused: the packaged app&apos;s permissions come from{" "}
          <code>desktop.capabilities</code> and{" "}
          <code>desktop.extraPermissions</code>. So are the flags denext sets itself (
          <code>--output</code>, <code>--target</code>, <code>--include</code>, <code>--icon</code>,
          {" "}
          <code>--config</code>, …). Config validation, the commands and the scripts all refuse
          them.
        </li>
        <li>
          The npm-resolution flags denext adds move resolution from the workspace&apos;s{" "}
          <code>node_modules</code>{" "}
          to Deno&apos;s cache, so pnpm patches and overrides do not apply inside the bundle.
        </li>
      </ul>
      <h3 id="desktop-absolute-imports">Local modules mapped by absolute path</h3>
      <p>
        A packaged app runs only from what it embeds. An import map target written as an absolute
        local path (<code>"denext/desktop": "file:///Users/me/denext/src/build/desktop.ts"</code> or
        {" "}
        <code>"/Users/me/…"</code>) is embedded, but a compiled binary resolves it to the build
        machine&apos;s path, so the app would read the module from that disk and fail with{" "}
        <code>Module not found</code>{" "}
        once it moves. When deno.json&apos;s import map (or the file its <code>importMap</code>{" "}
        names) has such a target, <code>denext desktop run</code>, <code>dev</code>{" "}
        and the package scripts build with a copy of the map whose local targets are relative (
        <code>.deno-desktop/import-map.json</code>, passed as <code>--import-map</code> through{" "}
        <code>desktopIncludeArgs</code>, so existing scripts need no regeneration). Relative targets
        and <code>jsr:</code> / <code>npm:</code> / <code>https:</code> imports build as before.
      </p>

      <h2 id="desktop-dev">Live reload (the Metro model)</h2>
      <p>
        During development the window can load straight from <code>denext dev</code>{" "}
        instead of the bundled export, the way a React Native app attaches to Metro: every edit
        hot-reloads in the native window. <code>denext desktop dev</code>{" "}
        starts the dev server (or attaches to one already answering on the port) and opens the
        window with its runtime in <strong>proxy mode</strong>: the window reverse-proxies{" "}
        <em>everything</em> — HTTP <em>and</em>{" "}
        the HMR WebSocket — over loopback to the dev server, so <code>location.origin</code>{" "}
        stays loopback and neither the CSP nor the dev origin gate has to be relaxed.
      </p>
      <Code lang="bash">
        {`denext desktop dev                 # start (or attach to) denext dev on :3000, open the window
denext desktop dev --port 4000     # a different dev server port
denext desktop dev --lan           # attach to a dev server elsewhere on your network
denext desktop dev --inspect-renderer               # and open the page to a debugger (free port)
denext desktop dev --inspect-renderer=127.0.0.1:9339  # on a port of your choice`}
      </Code>
      <p>
        The proxy path is a <strong>dev-only</strong> seam: <code>denext desktop dev</code> sets the
        {" "}
        <code>DENEXT_DESKTOP_DEV_URL</code>{" "}
        environment variable on the window process, and that is the only switch that turns proxy
        mode on. Like <code>run</code>, <code>desktop dev</code>{" "}
        builds the app into a temporary directory and launches it, but from a generated entry
        (<code>.denext/desktop-dev-entry.ts</code>) that marks the build as a dev build before your
        {" "}
        <code>desktop.ts</code>{" "}
        runs. The runtime honours the variable only in such a build or under the <code>deno</code>
        {" "}
        CLI (a packaged app ignores it), only for an <code>http:</code> loopback URL unless{" "}
        <code>--lan</code> also set its own opt-in, so a <code>denext desktop run</code>{" "}
        or a packaged build serves the static export exactly as before, whatever its environment.
        Ctrl-C stops the window; a dev server that <code>desktop dev</code>{" "}
        started is stopped too, and one it merely attached to is left running.
      </p>
      <h3 id="desktop-inspect-renderer">Debugging the window&apos;s page</h3>
      <p>
        <code>--inspect-renderer[=&lt;addr&gt;]</code>{" "}
        opens the window&apos;s renderer (the page, not the Deno runtime) to a debugger, so a test
        runner, an agent or a DevTools frontend can read the DOM, evaluate script, drive input and
        profile. With no address it picks a free loopback port. It prints the endpoint before the
        window opens and, on the Chrome DevTools Protocol, the page&apos;s{" "}
        <code>webSocketDebuggerUrl</code> and a <code>devtools://</code>{" "}
        URL to open in Chrome once the page has loaded. What it opens depends on the host&apos;s
        backend (<a href="#desktop-backend">
          <code>desktop.backend</code>
        </a>), with the same environment the runtime&apos;s own{" "}
        <code>deno desktop --inspect-renderer</code> sets:
      </p>
      <table class="table">
        <thead>
          <tr>
            <th>Backend</th>
            <th>Protocol</th>
            <th>Set on the window</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>CEF (every OS)</td>
            <td>
              CDP on <code>http://127.0.0.1:&lt;port&gt;</code>
            </td>
            <td>
              <code>LAUFEY_REMOTE_DEBUGGING_PORT</code>
            </td>
          </tr>
          <tr>
            <td>WebView2 (Windows)</td>
            <td>
              CDP on <code>http://127.0.0.1:&lt;port&gt;</code>
            </td>
            <td>
              <code>--remote-debugging-port</code> appended to{" "}
              <code>WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS</code>
            </td>
          </tr>
          <tr>
            <td>WebKitGTK (Linux)</td>
            <td>WebKit&apos;s own inspector, not CDP</td>
            <td>
              <code>WEBKIT_INSPECTOR_HTTP_SERVER</code>
            </td>
          </tr>
          <tr>
            <td>WKWebView (macOS)</td>
            <td>none remote: Safari &gt; Develop</td>
            <td>nothing</td>
          </tr>
        </tbody>
      </table>
      <Code lang="ts">
        {`// Any CDP client: list the pages, then evaluate in the window's page.
const [page] = await (await fetch("http://127.0.0.1:9339/json/list")).json();
const ws = new WebSocket(page.webSocketDebuggerUrl);
ws.onopen = () =>
  ws.send(JSON.stringify({
    id: 1,
    method: "Runtime.evaluate",
    params: { expression: "document.title", returnByValue: true },
  }));`}
      </Code>
      <Callout kind="note">
        The debugging port is full control of the page, its storage and its cookies, so the address
        must be loopback: a non-loopback one is refused unless you also pass{" "}
        <code>--inspect-renderer-allow-remote</code>{" "}
        (Chromium binds its port on loopback anyway; forward it if you must reach it from another
        machine). It is a <code>desktop dev</code>{" "}
        flag only, and the window&apos;s host honours these variables only while DevTools are on,
        which a packaged app has off unless <code>desktop.inspectable</code> is set.
      </Callout>
      <Callout kind="note">
        The target is <strong>loopback-only</strong> (<code>127.0.0.1</code> / <code>[::1]</code> /
        {" "}
        <code>localhost</code>) unless you pass <code>--lan</code>{" "}
        — the desktop window and its dev server normally run on the same machine. Attaching to a dev
        server elsewhere on the network (only with <code>--lan</code>; a non-loopback{" "}
        <code>--host</code>{" "}
        without it is refused) exposes the app and its source to anyone who can reach that address,
        so use it only on a network you trust. The token-gated <code>/_denext/desktop/*</code>{" "}
        endpoints (the capability bridge, the OAuth loopback sheet and the updater boot beacon) are
        always served locally and are never proxied to the dev server, and the per-launch desktop
        token is stripped from a request before it is forwarded.
      </Callout>
      <Callout kind="note">
        <strong>No extra permissions.</strong> <code>denext desktop dev</code>{" "}
        builds with the app&apos;s own <code>--allow-*</code>{" "}
        flags, the ones the scaffolded packaging scripts derive from its enabled capabilities (see
        {" "}
        <a href="#desktop-capabilities">Native capabilities</a>): the window talks only to the local
        dev server, which the baseline <code>--allow-net=127.0.0.1,localhost</code>{" "}
        already reaches. Only <code>--lan</code> adds the dev server&apos;s LAN address to{" "}
        <code>--allow-net</code>.
      </Callout>
      <Callout kind="note">
        In proxy mode the runtime injects its <code>globalThis.__denext</code>{" "}
        marker into the HTML the dev server returns, so <code>runtimePlatform()</code> reports{" "}
        <code>"desktop"</code> as in a real window, and <code>openAuthSession</code>{" "}
        and the OTA boot beacon work against the local runtime. The page is rewritten as it streams,
        so its first bytes and each streamed Suspense boundary reach the window when the dev server
        sends them; the marker goes right after the page&apos;s <code>&lt;head&gt;</code>{" "}
        (never inside a comment or a script). The per-launch token rides the page too, so the
        capability bridge (<code>secureStore</code>, <code>fs</code>, …) works. With{" "}
        <code>--lan</code>{" "}
        it does so only when the dev URL carries the dev server&apos;s per-run session token (<code>
          ?__denext_dev=…
        </code>, which <code>desktop dev --lan</code>{" "}
        passes the window), so the page comes from a server that refuses every other peer on the
        network; the token itself never leaves the machine.
      </Callout>

      <h2>Building for one or more architectures (macOS)</h2>
      <p>
        macOS runs on Apple Silicon (<code>arm64</code>) and Intel (<code>
          x86_64
        </code>). <code>deno desktop</code>{" "}
        builds one architecture at a time and can cross-compile, so the packaging script exposes an
        {" "}
        <code>--arch</code>{" "}
        flag. Pass it (and the other packaging flags) straight to the scaffolded task, or forward it
        to the verb after a literal <code>--</code>:
      </p>
      <Code lang="bash">
        {`# the machine's own architecture (default)
denext desktop package

# a specific architecture (cross-compiles if needed)
denext task desktop:package --arch arm64
denext task desktop:package --arch x86_64

# both, as two separate .app bundles
denext task desktop:package --arch both

# one universal .app whose binaries are lipo-merged (runs natively on both)
denext task desktop:package --arch universal
# …the same, forwarded through the verb:
denext desktop package -- --arch universal`}
      </Code>
      <p>
        A universal bundle is built by compiling both architectures and merging each Mach-O binary
        with{" "}
        <code>lipo</code>; the merged bundle is then re-signed (merging invalidates the previous
        signature). Everything lands in <code>dist/</code>: each <code>.app</code>{" "}
        and, by default, a <code>.dmg</code> of it (see <a href="#desktop-installers">Installers</a>
        {" "}
        for the <code>.pkg</code> and <code>--format</code>). Pass <code>--no-export</code>{" "}
        to reuse an existing <code>out/</code>.
      </p>

      <h2>Code signing</h2>
      <p>
        By default the bundle is <strong>ad-hoc</strong> signed (the <code>-</code>{" "}
        identity): it runs on your machine, but Gatekeeper blocks it on other Macs. To distribute,
        sign with a
        <strong>Developer ID Application</strong>{" "}
        certificate. This is a specific certificate type — not the <em>Apple Development</em>{" "}
        certificate Xcode creates for on-device testing, and being signed into Xcode does not make
        the tooling use it automatically.
      </p>
      <Callout kind="warn">
        You need a <strong>Developer ID Application</strong>{" "}
        certificate, issued from a paid Apple Developer account (you must be the Account Holder or
        an Admin). Create it in{" "}
        <strong>
          Xcode → Settings → Accounts → your team → Manage Certificates → + → Developer ID
          Application
        </strong>{" "}
        (or on developer.apple.com). Confirm it is installed with{" "}
        <code>security find-identity -p codesigning -v</code>.
      </Callout>
      <p>
        Point the packaging script at it with an environment variable — no secret is written into
        the repo:
      </p>
      <Code lang="bash">
        {`export DENEXT_CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)"
denext task desktop:package --arch universal`}
      </Code>
      <p>
        With a real identity the bundle is signed inside-out with the Hardened Runtime and a secure
        timestamp (both required for notarization). Provide a custom entitlements plist with{" "}
        <code>DENEXT_ENTITLEMENTS=/path/to/entitlements.plist</code>{" "}
        if your app needs specific capabilities.
      </p>
      <p id="desktop-macos-jit-entitlements">
        The Hardened Runtime denies a process executable memory for JIT code unless its signature
        grants it, so the script signs with these defaults:
      </p>
      <ul>
        <li>
          <strong>The main executable</strong> (it hosts V8):{" "}
          <code>com.apple.security.cs.allow-jit</code>,{" "}
          <code>com.apple.security.cs.allow-unsigned-executable-memory</code> and{" "}
          <code>com.apple.security.cs.disable-library-validation</code>, the set Deno signs its own
          release binary with (its <code>cli/entitlements.plist</code>) without the{" "}
          <code>allow-dyld-environment-variables</code> and{" "}
          <code>disable-executable-page-protection</code>{" "}
          keys, which V8 does not need. These keys are added to your{" "}
          <code>DENEXT_ENTITLEMENTS</code> / <code>desktop.macos.entitlements</code>{" "}
          when they don&apos;t set them; a key you set, to <code>false</code>{" "}
          too, is kept as you set it. Without explicit entitlements they are added to whatever{" "}
          <code>deno desktop</code>&apos;s own signing pass applied.
        </li>
        <li>
          <strong>The CEF helpers</strong> get Chromium&apos;s own: <code>allow-jit</code>{" "}
          for the Renderer and GPU helpers; <code>allow-unsigned-executable-memory</code> and{" "}
          <code>disable-library-validation</code>{" "}
          for the Plugin helper; none for the others. Other nested code (the runtime library, the
          CEF framework) keeps the entitlements it has.
        </li>
      </ul>
      <p>
        An ad-hoc signature (no identity) keeps every entitlement <code>deno desktop</code>{" "}
        applied and, like{" "}
        <code>deno desktop</code>&apos;s own ad-hoc pass, leaves the Hardened Runtime off: only
        notarization needs it, and that needs an identity. Check what an app was signed with with
        {" "}
        <code>codesign -d --entitlements - MyApp.app/Contents/MacOS/&lt;executable&gt;</code>.
      </p>
      <h3 id="desktop-macos-profile">A provisioning profile and restricted entitlements</h3>
      <p>
        Some entitlements are <em>restricted</em>: macOS honours{" "}
        <code>com.apple.developer.associated-domains</code> (native passkeys, universal links),{" "}
        <code>keychain-access-groups</code> and the other <code>com.apple.developer.*</code>{" "}
        keys only when the app carries a provisioning profile that grants them, and refuses to
        launch an app whose signature claims one its profile does not. Create an App ID with the
        capability for <code>desktop.app.identifier</code> and a <strong>Developer ID</strong>{" "}
        provisioning profile for it on developer.apple.com, then point <code>desktop.macos</code>
        {" "}
        at the profile and list the entitlements:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
desktop: {
  app: { identifier: "com.example.myapp" },
  macos: {
    // Account-specific: keep it out of the repo (DENEXT_PROVISIONING_PROFILE overrides the path).
    provisioningProfile: "../signing/myapp_Developer_ID.provisionprofile",
    entitlements: {
      "com.apple.developer.associated-domains": ["webcredentials:example.com"],
    },
  },
},`}
      </Code>
      <p>
        <code>scripts/package-macos.ts</code>{" "}
        checks the profile before it builds anything (a macOS profile, not expired, for the App ID
        {" "}
        <code>&lt;TeamID&gt;.&lt;identifier&gt;</code>, of the signing identity's team, and granting
        every restricted entitlement asked for) and names each mismatch. It signs with these
        entitlements merged over <code>DENEXT_ENTITLEMENTS</code>'s, adds the{" "}
        <code>com.apple.application-identifier</code> and{" "}
        <code>com.apple.developer.team-identifier</code>{" "}
        entitlements macOS matches the profile by, and embeds the profile as{" "}
        <code>Contents/embedded.provisionprofile</code>. It needs a real identity (
        <code>DENEXT_CODESIGN_IDENTITY</code>
        ): an ad-hoc signature cannot carry a profile. Check the result with{" "}
        <code>codesign -d --entitlements - MyApp.app</code>. For passkeys, the relying party also
        serves <code>https://&lt;rp-id&gt;/.well-known/apple-app-site-association</code> with{" "}
        <code>{`{"webcredentials":{"apps":["<TeamID>.<identifier>"]}}`}</code>{" "}
        (macOS fetches it through Apple's CDN, which can take a while to pick up a change).
      </p>
      <h3>
        Set up signing from <code>denext ui</code>
      </h3>
      <p>
        You do not have to know the identity string. The{" "}
        <a href="/docs/ui#desktop">Desktop panel</a> of <code>denext ui</code>{" "}
        lists the Developer ID Application identities actually in your keychain (and only those — an
        {" "}
        <em>Apple Development</em> certificate is filtered out on purpose), shows which{" "}
        <code>DENEXT_*</code> variables are already set, and composes the{" "}
        <code>denext desktop package</code>{" "}
        invocation with one copy-paste line per variable still unset — for the identity, a
        shell-quoted{" "}
        <code>export DENEXT_CODESIGN_IDENTITY='Developer ID Application: Your Name (TEAMID)'</code>.
        It runs no build and writes no file, and it never reads{" "}
        <code>DENEXT_WINDOWS_CERT_PASSWORD</code>, only whether it is set.
      </p>

      <h3 id="desktop-windows-cef">Windows apps on the CEF backend</h3>
      <p>
        On Windows the <code>cef</code>{" "}
        backend runs web content in Chromium&apos;s sandbox (denext&apos;s runtime), which CEF
        provides only inside its bootstrap: <code>&lt;App&gt;.exe</code>{" "}
        is CEF&apos;s bootstrap with your app&apos;s icon and version resources,{" "}
        <code>&lt;App&gt;.dll</code> is laufey&apos;s CEF host and{" "}
        <code>&lt;App&gt;.runtime.dll</code>{" "}
        the runtime. The package script lays the bundle out and signs every PE file in it
        (<a href="/docs/desktop-runtime#the-windows-cef-layout">
          the layout
        </a>). Three limits come with it:
      </p>
      <ul>
        <li>
          <strong>The app starts in its install folder</strong>{" "}
          when it is started from a shell or a shortcut: the bootstrap moves it there, so it does
          not keep the directory it was started from. <code>denext desktop run</code> /{" "}
          <code>dev</code>, the runtime&apos;s forked workers and the updater keep theirs. Build
          paths from <code>Deno.execPath()</code> or take absolute ones.
        </li>
        <li>
          <strong>An untrusted signature stops the app.</strong>{" "}
          A bootstrap signed with a certificate Windows doesn&apos;t trust refuses to start, so a
          self-signed development certificate must be trusted (Trusted Root and Trusted Publishers)
          before a build signed with it runs.
        </li>
        <li>
          <strong>An app from before the layout can&apos;t update into it.</strong>{" "}
          A CEF app packaged before this layout (on an older runtime) can&apos;t replace itself with
          one in the new layout through a{" "}
          <a href="#desktop-app-updates">full-app update</a>: reinstall it once.
        </li>
      </ul>
      <p id="desktop-windows-proxy">
        <strong>The proxy setting.</strong>{" "}
        Under the OS proxy configuration Chromium holds every request, the loopback ones included,
        until its proxy resolver is ready, so on a network where WPAD / PAC discovery is slow the
        page&apos;s WebSocket to the runtime&apos;s loopback relay (the Live socket, say) used to
        wait for it at startup. Under denext&apos;s runtime the Windows CEF host starts resolving
        the proxy as the window is created, so that wait overlaps the app&apos;s own startup, and
        {" "}
        <code>desktop.windows.proxy</code> chooses the launch setting: <code>"system"</code>{" "}
        (the default: the OS configuration, WPAD and PAC files included) or <code>"direct"</code>
        {" "}
        (no proxy at all, so nothing waits on proxy discovery; only for an app whose users never
        need a proxy). Under a PAC file that took 12 s, the relay WebSocket connected after 11.7 s
        with <code>"system"</code> and 14 ms with{" "}
        <code>"direct"</code>. The package script writes it to the bundle&apos;s{" "}
        <code>laufey-launch.json</code>; <code>denext desktop run</code> / <code>dev</code>{" "}
        pass it as{" "}
        <code>LAUFEY_PROXY</code>; a proxy switch on the app&apos;s own command line wins. The
        webview backend and macOS / Linux ignore it.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  desktop: { windows: { proxy: "direct" } }, // or "system" (the default)
};`}
      </Code>

      <h2 id="notarization">Notarization</h2>
      <p>
        Notarization is a separate step: Apple scans the signed bundle and issues a ticket that you
        staple into the app so it opens without a warning offline. First store your notary
        credentials once in a keychain profile:
      </p>
      <Code lang="bash">
        {`xcrun notarytool store-credentials "denext-notary" \\
  --apple-id "you@example.com" \\
  --team-id  "TEAMID" \\
  --password "app-specific-password"   # from appleid.apple.com`}
      </Code>
      <p>
        Then set the profile name (or, instead of a profile, an App Store Connect API key:{" "}
        <code>DENEXT_NOTARY_KEY</code> with the <code>.p8</code> path,{" "}
        <code>DENEXT_NOTARY_KEY_ID</code>, and <code>DENEXT_NOTARY_ISSUER</code>{" "}
        for a team key); the script submits the bundle, waits for the result, and staples the
        ticket:
      </p>
      <Code lang="bash">
        {`export DENEXT_CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)"
export DENEXT_NOTARY_PROFILE="denext-notary"
denext task desktop:package --arch universal`}
      </Code>
      <p>
        Each artifact in <code>dist/</code> gets its own ticket. The <code>.app</code>{" "}
        is notarized and stapled first, so the installers hold the stapled app (it keeps its ticket
        when a user copies it out of the disk image). Then the <code>.dmg</code>{" "}
        is code-signed with the same identity (with a secure timestamp), and it and a signed{" "}
        <code>.pkg</code>{" "}
        are notarized and stapled too, submitted together: a disk image is code of its own to
        Gatekeeper, which refuses an unsigned one (<code>source=no usable signature</code> from{" "}
        <code>spctl -a -t open --context context:primary-signature</code>) whatever app it holds.
        Every stapled ticket is checked with{" "}
        <code>xcrun stapler validate</code>, and then Gatekeeper is asked about each installer the
        way a downloader&apos;s Mac asks:{" "}
        <code>spctl --assess --type open --context context:primary-signature</code> for the{" "}
        <code>.dmg</code> and <code>spctl --assess --type install</code> for the{" "}
        <code>.pkg</code>. A refusal fails the run instead of shipping an installer Gatekeeper
        blocks.
      </p>
      <p>
        The script&apos;s last line names what each kind of artifact is, and says{" "}
        <em>ready to distribute</em> only when every one is signed, notarized and stapled:
      </p>
      <Code lang="text">
        {`  (.app signed + notarized + stapled; .dmg signed + notarized + stapled — ready to distribute)
  (.app signed, NOT notarized; .dmg signed, NOT notarized — set DENEXT_NOTARY_PROFILE …)
  (.app ad-hoc signed; .dmg unsigned — not distributable; see the macOS distribution doc)`}
      </Code>
      <p>
        Without an identity (or with the ad-hoc <code>-</code>) the <code>.dmg</code>{" "}
        is left unsigned. A packaging script written before an installer was notarized on its own
        adopts this with <code>denext desktop package --regenerate-scripts</code>; until then{" "}
        <code>denext desktop package</code>, <code>denext desktop doctor</code> and{" "}
        <code>denext doctor</code> warn that it ships its <code>.dmg</code> un-notarized.
      </p>

      <h2>Linux</h2>
      <p>
        <code>denext desktop package</code> on a Linux host (or <code>--target-os linux</code>{" "}
        from any OS) runs <code>scripts/package-linux.ts</code>. <code>deno desktop</code>{" "}
        produces a complete bundle directory — the executable, its{" "}
        <code>.so</code>, and a freedesktop <code>.desktop</code>{" "}
        launcher — which the script wraps in a <code>.tar.gz</code> and a <code>.deb</code>{" "}
        per architecture (an <code>.rpm</code> and an AppImage on request; see{" "}
        <a href="#desktop-installers">Installers</a>). It cross-builds from any OS and takes an{" "}
        <code>--arch host|x86_64|arm64|both</code>{" "}
        flag, so the same distribution flow works from a Mac or in CI:
      </p>
      <Code lang="bash">
        {`# host arch (default); on macOS this cross-builds a Linux bundle
denext desktop package --target-os linux

# both Linux arches, with every installer
denext task desktop:package:linux --arch both --format tar.gz,deb,rpm,appimage`}
      </Code>
      <Callout kind="note">
        The end user's Linux desktop needs a <strong>WebKitGTK</strong> runtime (<code>
          webkit2gtk
        </code>) for the window. The <code>.deb</code> and <code>.rpm</code>{" "}
        declare it (<code>libwebkit2gtk-4.1-0</code> /{" "}
        <code>libwebkit2gtk-4.1.so.0</code>), so apt and dnf install it with the app; the{" "}
        <code>.tar.gz</code>{" "}
        and the AppImage leave it to the machine. There is no code-signing/notarization step on
        Linux.
      </Callout>
      <Callout kind="note">
        An AppImage bundles the app, never the toolkit: with the webview backend the host needs{" "}
        <strong>WebKitGTK 4.1 and GTK 3</strong> (<code>libwebkit2gtk-4.1.so.0</code>,{" "}
        <code>libgtk-3.so.0</code>; Debian/Ubuntu <code>libwebkit2gtk-4.1-0</code>, Fedora{" "}
        <code>webkit2gtk4.1</code>), as on any machine without a <code>.deb</code>/
        <code>.rpm</code>{" "}
        to pull them in. A CEF build carries Chromium and needs only the usual desktop system
        libraries (GTK 3, NSS, ALSA, X11 / Wayland). denext does not try to bundle GTK. The
        AppImage&apos;s AppStream metainfo lists what the host must provide; declare more with{" "}
        <code>desktop.linux.appImage.requires</code> (sonames, e.g.{" "}
        <code>["libvte-2.91.so.0"]</code>). The AppImage runtime <code>appimagetool</code>{" "}
        prepends is denext&apos;s pin, type2-runtime <code>20251108</code>{" "}
        for x86_64 and aarch64: downloaded once into the toolchain cache, SHA-256-verified (a
        mismatch fails the build) and passed as <code>--runtime-file</code>, never the moving{" "}
        <code>continuous</code> release.
      </Callout>
      <Callout kind="note">
        A CEF app runs its web content in Chromium&apos;s sandbox (denext&apos;s runtime). Where
        unprivileged user namespaces are restricted (Ubuntu 23.10+), that needs the{" "}
        <code>chrome-sandbox</code> helper installed root-owned and setuid: the <code>.deb</code>
        {" "}
        and <code>.rpm</code>{" "}
        install it with mode 4755 and every other file without group / other write or special bits.
        A <code>.tar.gz</code> or an AppImage can&apos;t (the user unpacks it, or it mounts{" "}
        <code>nosuid</code>), so there the runtime turns the sandbox off with a warning when it has
        no user namespaces.
      </Callout>

      <h3 id="desktop-linux-entry">The .desktop entry and AppStream metadata</h3>
      <p>
        Every <code>.desktop</code> entry denext writes — the one the <code>.deb</code> /{" "}
        <code>.rpm</code> install, and the bundle&apos;s own that the <code>.tar.gz</code>{" "}
        and the AppImage carry — takes its keys from{" "}
        <code>desktop.linux.desktopEntry</code>. The default is <code>Categories=Utility;</code>
        {" "}
        and nothing else. The package script rewrites the bundle&apos;s own entry after{" "}
        <code>deno desktop</code> writes it: <code>Name</code> is <code>desktop.app.name</code>{" "}
        (not the bundle directory&apos;s <code>&lt;name&gt;-&lt;arch&gt;</code>), and{" "}
        <code>Icon</code>{" "}
        names the entry&apos;s app id, with the icon copied beside it under that name. Values are
        escaped per the Desktop Entry specification, and the config refuses a category, MIME type or
        window class that could add a line or a key. Because the scripts read the config when they
        run, a change needs no edit to <code>scripts/package-linux.ts</code>.
      </p>
      <Code lang="ts">
        {`// denext.config.ts — a terminal app
export default {
  desktop: {
    linux: {
      desktopEntry: {
        categories: ["System", "TerminalEmulator"], // default ["Utility"]
        keywords: ["shell", "console", "prompt"],
        genericName: "Terminal",
        mimeTypes: ["application/x-shellscript"], // opened files arrive as %F
        // startupWMClass: only for a window that reports a class other than the app id
      },
      appImage: { requires: ["libvte-2.91.so.0"] }, // listed in the AppImage's metainfo
    },
    installers: { publisher: "Acme Inc.", email: "apps@acme.example" },
  },
};`}
      </Code>
      <p>
        The <code>.deb</code>, <code>.rpm</code> and AppImage also install AppStream metainfo,{" "}
        <code>usr/share/metainfo/&lt;desktop.app.identifier&gt;.metainfo.xml</code>: the name, the
        description as its summary, deno.json&apos;s{" "}
        <code>license</code>, the publisher, the address in{" "}
        <code>desktop.installers.email</code>, the <code>.desktop</code>{" "}
        file it launches, an all-ages OARS content rating and the version as its release, so
        software centres (GNOME Software, Discover) list the app.
      </p>
      <p>
        A Node-API addon (<code>*.node</code>) built against a distribution&apos;s shared Node.js
        (its dynamic section names <code>libnode.so.&lt;abi&gt;</code>, what <code>node-gyp</code>
        {" "}
        produces under Debian&apos;s or Fedora&apos;s <code>nodejs</code>{" "}
        package) cannot load in the app&apos;s runtime. Linux packaging reads every ELF addon in the
        bundle and in <code>.deno-desktop/sidecars/</code> with <code>readelf -d</code> (else{" "}
        <code>objdump -p</code> or{" "}
        <code>ldd</code>) and fails naming the addon: rebuild it against Node&apos;s own headers (a
        Node.js from nodejs.org) or use the package&apos;s npm prebuilt. With none of those tools on
        the host the check is skipped with a note. <code>denext desktop doctor</code>{" "}
        runs the same check over the project&apos;s <code>node_modules</code> and{" "}
        <code>.deno-desktop/</code> (<code>native-addons</code>).
      </p>

      <h3 id="desktop-linux-session">What the session provides</h3>
      <p>
        Linux desktops differ in what they run: a tray host, a Secret Service (and whether it is
        unlocked), a notification server, the xdg-desktop-portal interfaces. The runtime probes the
        session itself instead of guessing from the desktop&apos;s name (
        <code>Deno.desktop.platformFeatures()</code>, on denext&apos;s runtime), and denext passes
        the facts on: <code>appCapabilities()</code> reports <code>trayHost</code>,{" "}
        <code>trayReason</code>, <code>secretService</code>, <code>sessionType</code>,{" "}
        <code>cookieEncryption</code>, the CEF sandbox (<code>sandbox</code>,{" "}
        <code>sandboxReason</code>), the file chooser (<code>fileChooser</code>,{" "}
        <code>fileChooserReason</code>), and, where the runtime probes them, KWin&apos;s blur behind
        windows (<code>windowBlur</code>: <code>"kwin-wayland"</code> / <code>"kwin-x11"</code>,
        {" "}
        <code>windowBlurReason</code>) and native passkeys with USB security keys (<code>
          passkeys
        </code>: <code>"security-keys"</code>, <code>passkeysReason</code>), and{" "}
        <code>windowCapabilities()</code> reports <code>sessionType</code> and{" "}
        <code>cookieEncryption</code>. Under an older runtime each fact reads{" "}
        <code>"unknown"</code>. A missing feature rejects <code>unsupported</code>{" "}
        with the reason in <code>error.data.reason</code>, never silently.
      </p>
      <p>
        With the login keyring locked and no one to answer the unlock prompt (a headless or ssh
        session), or on KDE with the wallet not open, Chromium would wait forever for its cookie
        key. The CEF backend checks first. A profile with no cookies encrypted with the OS key
        starts with{" "}
        <code>--password-store=basic</code>: the app works, its cookies are stored with a fixed key
        (obfuscated, not protected by the OS), and <code>cookieEncryption</code> reads{" "}
        <code>"basic"</code>; the profile moves to the OS key the first time a launch can reach it.
        A profile that already holds such cookies is never switched, since Chromium would delete
        them: the app starts, and requests that carry a cookie wait until someone unlocks the
        keyring or opens the wallet.
      </p>
      <p id="desktop-cef-macos-cookies">
        <strong>CEF cookies on macOS.</strong>{" "}
        Under denext&apos;s runtime a team-signed CEF app (a Developer ID or Apple Development
        identity, with{" "}
        <code>desktop.app.identifier</code>) keeps its cookie key in a login-keychain item of its
        own, <code>"&lt;app id&gt; Safe Storage"</code> (account{" "}
        <code>&lt;app id&gt;</code>, as Electron does), not Chromium&apos;s shared{" "}
        <code>"Chromium Safe Storage"</code>{" "}
        item, so another program asking for it gets macOS&apos;s prompt and{" "}
        <code>cookieEncryption</code> reads{" "}
        <code>"os"</code>. A profile written before (under Chromium&apos;s mock keychain) moves to
        the new key once, at the first launch, before CEF starts; if that fails the launch keeps the
        mock keychain, says why on stderr and deletes nothing. The package script signs the{" "}
        <code>liblaufey_keychain_interpose.dylib</code>{" "}
        the host links with the other Mach-O files. An ad-hoc signed or unsigned build (a
        development run, an unsigned package) keeps the mock keychain, whose key is a constant: its
        cookies are only obfuscated and <code>cookieEncryption</code> reads <code>"basic"</code>
        {" "}
        (each rebuild of such a build would otherwise be asked for keychain access). The WebView
        backend (WKWebView) keeps cookies in WebKit&apos;s own store; on Windows CEF uses DPAPI (
        <code>"os"</code>).
      </p>
      <p id="desktop-cef-macos-x64-quit">
        <strong>Known issue: CEF on an Intel Mac at quit (older runtimes).</strong>{" "}
        Under an older runtime a CEF app on macOS x64 (x86_64) can crash in Chromium&apos;s own
        teardown when it quits, about once in 5,600 launches. The app has already finished by then,
        but profile writes still in flight can be lost and macOS keeps a crash report. Apple
        silicon, the WebView backend and the other OSes are not affected. denext&apos;s runtime
        fixes it: its CEF shutdown ends with <code>_exit</code>{" "}
        once the helpers have ended, as on Windows, instead of running exit&apos;s destructors.
      </p>
      <p>
        The runtime&apos;s own <code>Deno.desktop.clipboard</code> <code>change</code>{" "}
        event may be absent: under CEF on a Wayland compositor without data-control,{" "}
        <code>capabilities().changeEvents</code> is <code>false</code>{" "}
        and the event never fires. Check it before relying on the event. denext&apos;s{" "}
        <code>clipboard</code> capability reads and writes without it, so it needs no change.
      </p>
      <p>
        Linux&apos;s <code>clipboard</code>{" "}
        works whether or not the app has focus (on Wayland too), so an app in the background reads
        it while the session is unlocked, as on macOS and Windows: read it in response to the user.
        While the session is locked, reads are refused (text and HTML read empty,{" "}
        <code>clipboardFormats()</code>{" "}
        lists nothing; writes still work). That relies on the screen locker setting logind&apos;s
        {" "}
        <code>LockedHint</code>, which GNOME and KDE do and many wlroots lockers don&apos;t, and
        where logind can&apos;t be asked reads are allowed. An image read takes{" "}
        <code>image/png</code>, <code>image/jpeg</code>, <code>image/bmp</code> or{" "}
        <code>image/gif</code>{" "}
        (re-encoded as PNG); another app&apos;s other image formats read as no image.
      </p>
      <p>
        On the Linux WebView backend a <code>fetch</code> response body is not a byte stream:{" "}
        <code>{`response.body.getReader({ mode: "byob" })`}</code>{" "}
        throws. The runtime turns off WebKitGTK&apos;s byte-stream fetch source, which held a
        streamed body&apos;s tail back until more data came
        (<a href="https://bugs.webkit.org/show_bug.cgi?id=322545">
          WebKit bug 322545
        </a>), until WebKitGTK ships the fix. Default readers, <code>text()</code>,{" "}
        <code>arrayBuffer()</code> and <code>{`new ReadableStream({ type: "bytes" })`}</code>{" "}
        are unaffected.
      </p>
      <p>
        On Windows&apos; WebView2 backend only what the page <code>fetch</code>es (or reads through
        {" "}
        <code>EventSource</code>) streams: navigations and subresources arrive whole
        (<a href="https://github.com/MicrosoftEdge/WebView2Feedback/issues/3519">
          WebView2Feedback#3519
        </a>). Stream through those, or use the <code>cef</code> backend.
      </p>
      <p>
        The probe&apos;s answer can change while the app runs: when a tray host starts or goes away
        (the GNOME AppIndicator extension enabled, say), <code>onAppCapabilitiesChanged</code> from
        {" "}
        <code>denext/desktop/app</code>{" "}
        calls its handler with fresh capabilities; create the tray icon again when <code>tray</code>
        {" "}
        turns <code>true</code>.
      </p>
      <p>
        <code>denext desktop doctor</code>{" "}
        checks a machine before you ship to it: the pinned runtime and whether <code>deno</code>
        {" "}
        matches it, and on Linux (or with{" "}
        <code>--linux</code>) the session type (as the runtime reads it: the display that is there,
        so a session labelled Wayland with only an X display is X11), the D-Bus session bus, a tray
        host (on X11 a window manager&apos;s XEmbed tray works too: the doctor asks the display who
        owns <code>_NET_SYSTEM_TRAY_S&lt;n&gt;</code>{" "}
        and names it, such as i3bar), the Secret Service and its lock state (a locked gnome-keyring
        keyring with no password unlocks on first use without a prompt, which the doctor tells apart
        from one that prompts), the cookie store a CEF window starts with (<code>os</code>, or{" "}
        <code>basic</code>{" "}
        where no one can hand Chromium the key, with the fix), libsecret, a notification server (one
        D-Bus starts on demand is started as the runtime would, and a failure shows D-Bus&apos;s
        reason) and the portal interfaces with their versions; whether the portal can register the
        app&apos;s id (so a click on a notification starts the app when it isn&apos;t running),
        telling a portal that is too old (before 1.19) from one that is installed but doesn&apos;t
        start; a systemd user manager (a scheduled notification is posted while the app is closed);
        a dock that reads launcher badges; on Windows, for a CEF app, whether{" "}
        <code>DENEXT_WINDOWS_CERT</code>{" "}
        chains to a root the machine trusts (see the signing note below); and, for a CEF app, the
        Chromium sandbox the machine allows (unprivileged user namespaces, else only the{" "}
        <code>.deb</code> / <code>.rpm</code>&apos;s setuid{" "}
        <code>chrome-sandbox</code>, else none as root), with{" "}
        <code>desktop.linux.requireSandbox</code>{" "}
        for an app that would rather not start unsandboxed. It reads the session bus with{" "}
        <code>busctl</code> or <code>gdbus</code>{" "}
        (never starting or unlocking the keyring), prints a fix for each missing piece (the
        AppIndicator extension,{" "}
        <code>libsecret-1-0</code>, unlocking the keyring, a portal backend), and exits 1 on an
        error. <code>--json</code> prints the report as data.
      </p>
      <p>
        <strong>The Chromium sandbox on Linux (CEF).</strong>{" "}
        A CEF window runs its web content in Chromium&apos;s sandbox through unprivileged user
        namespaces, or, where those are restricted (Ubuntu 23.10 and later), through the setuid{" "}
        <code>chrome-sandbox</code> helper the <code>.deb</code> and <code>.rpm</code> install. A
        {" "}
        <code>.tar.gz</code> or AppImage there runs unsandboxed, and{" "}
        <code>appCapabilities().sandbox</code> reads <code>"off"</code>{" "}
        with the runtime&apos;s reason in <code>sandboxReason</code>. Set{" "}
        <code>desktop.linux.requireSandbox: true</code>{" "}
        to refuse that instead: the package script writes <code>"requireSandbox": true</code>{" "}
        into the bundle&apos;s{" "}
        <code>laufey-launch.json</code>, and the app then exits with status 78 and one line saying
        why (<code>LAUFEY_REQUIRE_SANDBOX=1</code> does the same from a launcher; <code>=0</code>
        {" "}
        can&apos;t undo a shipped <code>true</code>).
      </p>
      <Code lang="bash">
        {`denext desktop doctor          # the runtime; on Linux the session too
denext desktop doctor --json   # the same as JSON (CI)`}
      </Code>

      <h2 id="desktop-installers">Installers</h2>
      <p>
        Each package script wraps the bundle it finished in the installers for its OS. Pick them per
        OS in <code>denext.config.ts</code>, or for one run with <code>--format</code>{" "}
        (comma-separated; it replaces the list). An empty list (<code>macos: []</code>) builds just
        the bundle — the <code>.app</code> or the app directory — with no installer:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  desktop: {
    installers: {
      macos: ["dmg", "pkg"], // default ["dmg"]
      linux: ["tar.gz", "deb", "rpm"], // default ["tar.gz", "deb"]
      windows: ["msi", "zip"], // default ["msi"]
      publisher: "Acme Inc.", // MSI Manufacturer, .deb Maintainer, .rpm Vendor
      email: "apps@acme.example", // .deb Maintainer "Acme Inc. <apps@acme.example>", .rpm Packager
      description: "Acme's desktop app",
    },
  },
};`}
      </Code>
      <Code lang="bash">
        {`denext desktop package --format dmg,pkg
denext desktop package --target-os windows --format msi,zip`}
      </Code>
      <ul>
        <li>
          <strong>macOS</strong> — the <code>.app</code> always; <code>dmg</code>{" "}
          (a drag-to-Applications disk image,{" "}
          <code>hdiutil</code>; built at a private mount point in a temporary folder beside it,
          never under <code>/Volumes</code>, so it works on a sandboxed CI runner) and{" "}
          <code>pkg</code> (<code>productbuild</code>, installing into <code>/Applications</code>
          {" "}
          — what MDM tools and <code>installer -pkg</code> deploy). Set{" "}
          <code>DENEXT_INSTALLER_IDENTITY</code> to a <em>Developer ID Installer</em>{" "}
          identity to sign the{" "}
          <code>.pkg</code>; with notary credentials it is notarized and stapled like the app (see
          {" "}
          <a href="#notarization">Notarization</a>), as is the{" "}
          <code>.dmg</code>, which is code-signed with the app&apos;s identity. Without one the{" "}
          <code>.pkg</code> is unsigned, which Gatekeeper and MDM reject.
        </li>
        <li>
          <strong>Linux</strong> — <code>tar.gz</code>, <code>deb</code>{" "}
          (written by denext itself, no tool, cross-builds anywhere), <code>rpm</code> (needs{" "}
          <code>rpmbuild</code>: Fedora/RHEL, <code>apt install rpm</code>,{" "}
          <code>brew install rpm</code>) and <code>appimage</code> (needs{" "}
          <code>appimagetool</code>; its runtime is denext&apos;s pinned one, see{" "}
          <a href="#desktop-linux-entry">above</a>). The <code>.deb</code> and <code>.rpm</code>
          {" "}
          install the app to <code>/usr/lib/&lt;app&gt;</code> with a{" "}
          <code>/usr/bin/&lt;app&gt;</code> link, a <code>.desktop</code> entry named after{" "}
          <code>desktop.app.identifier</code>, the icon (pixmaps and the hicolor theme), and every
          {" "}
          <code>desktop.app.deepLinks</code> scheme as an <code>x-scheme-handler</code>.
        </li>
        <li>
          <strong>Windows</strong> — <code>msi</code> (needs WiX 5 on a Windows host:{" "}
          <code>dotnet tool install --global wix --version 5.0.2</code>) and <code>zip</code>. The
          {" "}
          <code>.msi</code> installs per-user into <code>%LOCALAPPDATA%\Programs\&lt;App&gt;</code>
          {" "}
          with no administrator rights, or per-machine into <code>Program Files</code> with{" "}
          <code>msiexec /i app.msi ALLUSERS=1</code>{" "}
          (what an MDM or a software-deployment tool runs). It adds a Start-menu shortcut, an
          Add/Remove Programs entry with the app's icon, and the deep-link schemes under the
          install's own hive; a newer version upgrades in place (the UpgradeCode is derived from
          {" "}
          <code>desktop.app.identifier</code>, the same one{" "}
          <code>deno desktop</code>'s own MSI uses), and uninstalling removes all of it. It is
          Authenticode-signed with the same certificate as the app&apos;s executables when{" "}
          <code>DENEXT_WINDOWS_CERT</code>{" "}
          is set. Without WiX 5 (an installed WiX 6 does not count), or when <code>wix build</code>
          {" "}
          fails, the default <code>.msi</code> falls back to the <code>.zip</code> with a warning.
          {" "}
          <code>--arch arm64</code> (or{" "}
          <code>both</code>) builds Windows on Arm bundles on the pinned runtime&apos;s{" "}
          <code>aarch64-pc-windows-msvc</code> archives; their <code>.msi</code>{" "}
          declares Windows Installer schema 500, which an Arm64 package needs.
        </li>
      </ul>
      <p>
        The package version is deno.json's <code>version</code> (an MSI keeps its numeric{" "}
        <code>major.minor.build</code>; the <code>.deb</code>/<code>
          .rpm
        </code>{" "}
        turn a <code>-rc.1</code> prerelease into{" "}
        <code>~rc.1</code>, which sorts before the release). A default installer whose tool is
        missing, or that cannot express the version (a CalVer <code>2026.10.2</code>{" "}
        overflows an MSI&apos;s 255 major), is skipped with a warning that says how to fix it; one
        you asked for — in <code>--format</code> or the config — fails the run.
      </p>
      <p>
        Two metadata fallbacks are warned about on every run. The version is deno.json&apos;s{" "}
        <code>version</code>, else{" "}
        <code>package.json</code>&apos;s; with neither, the installers say{" "}
        <code>1.0.0</code>, so no later build can upgrade them. With no{" "}
        <code>desktop.app.identifier</code> the app is{" "}
        <code>com.deno.desktop.&lt;name&gt;</code>, which also derives the MSI UpgradeCode: set your
        own before the first release, because changing it later makes the next version install
        beside the old one instead of upgrading it.
      </p>
      <Callout kind="note">
        The installers wrap the bundle the script <em>finished</em>, not a second{" "}
        <code>deno desktop --output app.msi|.deb|.rpm</code>{" "}
        build: that one-step path stages its own copy, so it would miss the{" "}
        <code>laufey-launch.json</code>{" "}
        that turns DevTools off in a packaged app, the app-local VC++ runtime and the signed{" "}
        <code>.exe</code>; its MSI is also per-machine only with no major upgrade. MSIX and Flatpak
        are not built: MSIX needs a trusted signing certificate even to sideload and runs the app in
        a container that the runtime's per-app storage and deep-link registration do not account
        for; Flatpak needs a runtime/SDK manifest and a portal-aware WebKitGTK sandbox. Both are
        better served by the formats above today. Snap and a Mac App Store build are not made
        either: their sandboxes break the same per-app storage and deep-link registration.
      </Callout>

      <h3 id="desktop-package-helpers">Package-script helpers</h3>
      <p>
        The scaffolded <code>scripts/package-*.ts</code> are thin: they import their steps from{" "}
        <code>denext/desktop</code>, so a project that adds its own step (a validator, an extra
        artifact) uses the same probes. A tool check never runs a shell:
      </p>
      <ul>
        <li>
          <code>desktopHasTool(cmd)</code> — whether <code>cmd</code> is on PATH (each{" "}
          <code>PATH</code> directory checked for an executable file; on Windows{" "}
          <code>where.exe</code>). A name with a path separator, whitespace or a shell character is
          never found.
        </li>
        <li>
          <code>desktopRequireTool(tool, format, explicit)</code>{" "}
          — the same probe for an installer&apos;s tool: when it is missing, a default format is
          skipped with a warning and an asked-for one fails, either way naming how to install it (
          <code>rpmbuild</code>, <code>appimagetool</code>, <code>dpkg-deb</code>, <code>wix</code>,
          {" "}
          <code>signtool</code>, <code>zip</code>, <code>tar</code>).
        </li>
        <li>
          <code>desktopToolGate(why, format, explicit)</code>{" "}
          — that decision for any other reason a format can&apos;t be built.
        </li>
        <li>
          <code>buildDesktopDeb</code> / <code>buildDesktopRpm</code> /{" "}
          <code>buildDesktopTarball</code> / <code>buildDesktopAppImage</code>{" "}
          — the Linux builders, given the package metadata (<code>desktopPackageMeta</code>, read
          from the config when the script runs) and the finished bundle.
        </li>
      </ul>
      <Code lang="ts">
        {`// scripts/package-linux.ts — an extra, optional step
const { desktopHasTool } = await import("denext/desktop");
if (await desktopHasTool("lintian")) {
  await new Deno.Command("lintian", { args: ["dist/my-app-x64.deb"] }).output();
}`}
      </Code>

      <h2 id="desktop-sign-in">Sign-in on Deno Desktop</h2>
      <p>
        In a Deno Desktop window (<code>runtimePlatform()</code> is{" "}
        <code>"desktop"</code>), the same{" "}
        <a href="/docs/mobile#auth-sessions">
          <code>openAuthSession</code>
        </a>{" "}
        call runs the RFC 8252 loopback flow instead, once the <code>auth-session</code>{" "}
        capability is on (<code>denext desktop add auth-session</code>; the runtime refuses it until
        then): the desktop runtime opens the provider's page in the system browser, listens once on
        an ephemeral <code>127.0.0.1</code>{" "}
        port, rewrites the host and port of the authorization URL's <code>redirect_uri</code>{" "}
        to that listener (keeping its path and query), and resolves with the callback URL when the
        provider redirects there. The browser tab then shows a static "You can close this tab."
        page.
      </p>
      <Code lang="tsx">
        {`"use client";
import { openAuthSession, runtimePlatform } from "denext/mobile";

export async function signIn() {
  const state = crypto.randomUUID();
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  const desktop = runtimePlatform() === "desktop";
  const authorize = new URL("https://auth.example.com/authorize");
  authorize.searchParams.set(
    "redirect_uri",
    desktop ? "http://127.0.0.1/auth/callback" : "myapp://auth/callback",
  );
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("code_challenge", challenge); // required: pkce_required otherwise
  authorize.searchParams.set("code_challenge_method", "S256");
  // callbackScheme is required by the type, and ignored with a loopback redirect_uri.
  const { url } = await openAuthSession(authorize.href, { callbackScheme: "myapp" });
  const params = new URL(url).searchParams;
  if (params.get("state") !== state) throw new Error("state mismatch");
  // exchange params.get("code") with the PKCE verifier
}`}
      </Code>
      <ul>
        <li>
          <strong>
            <code>callbackScheme</code> is ignored with a loopback <code>redirect_uri</code>,
          </strong>{" "}
          and the <code>redirect_uri</code> must be a loopback <code>http</code>{" "}
          URI with no fragment: <code>http://127.0.0.1/...</code> (<code>localhost</code> and{" "}
          <code>[::1]</code> are accepted and rewritten to <code>127.0.0.1</code>, unless{" "}
          <code>loopbackPort</code> is set). The authorization URL itself must be{" "}
          <code>https</code>. Anything else rejects <code>invalid</code>. Register the loopback{" "}
          redirect with the provider as a desktop / native client that allows any port, since the
          port changes on every sign-in.
        </li>
        <li>
          <strong>
            PKCE S256 and <code>state</code> are required,
          </strong>{" "}
          here more than anywhere. Any process on the machine can connect to the loopback port, so a
          local program that finds it can race a forged redirect in before the real browser (RFC
          8252 §8.1). The runtime listens on <code>127.0.0.1</code> and <code>::1</code>{" "}
          alike, on one port (IPv4 alone on a host without IPv6), so no other program can hold the
          address a browser tries first. When the authorization URL carries a{" "}
          <code>state</code>, only a callback with that exact <code>state</code>{" "}
          completes the session; any other gets an error page and the session keeps waiting. The
          authorization URL must carry a <code>code_challenge</code> and{" "}
          <code>code_challenge_method=S256</code>, so an intercepted <code>code</code>{" "}
          is useless without your verifier; without them the runtime refuses the session with{" "}
          <code>pkce_required</code>, as on every other platform. A provider that binds the code to
          the client another way takes <code>pkce: "not-applicable"</code> with a{" "}
          <code>reason</code>, and then the URL must carry a <code>state</code>. Generate{" "}
          <code>state</code> and re-check it on the callback too.
        </li>
        <li>
          <strong>The browser reports no cancel, so denext shows one.</strong>{" "}
          The app cannot see the user close the browser tab. While the session waits, a small modal
          over the app says "Finish signing in in your browser." with a Cancel button (Escape works
          too), which ends the session with <code>cancelled</code>. Aborting <code>signal</code>
          {" "}
          does the same. Pass <code>cancelOverlay: false</code> to render your own button wired to
          {" "}
          <code>signal</code>, or <code>{"{ message, cancelLabel }"}</code>{" "}
          to translate it. The timeout stays the backstop: <code>timeoutMs</code>{" "}
          (default 5 minutes on desktop), then <code>timeout</code>. One session runs at a time (
          <code>busy</code>), and outside a desktop window the call takes the web path.
        </li>
        <li>
          <strong>
            A provider with a fixed loopback redirect: <code>loopbackPort</code>.
          </strong>{" "}
          Some providers accept only the exact loopback redirect they registered (OpenAI&apos;s
          Codex sign-in uses{" "}
          <code>http://localhost:1455/auth/callback</code>). Pass the port, and the runtime listens
          on it instead of an ephemeral one; the <code>redirect_uri</code>{" "}
          then keeps its host as written (<code>localhost</code> stays{" "}
          <code>localhost</code>) and must name that port or none:
          <Code lang="ts">
            {`const { url } = await openAuthSession(authorize.href, {
  callbackScheme: "myapp", // ignored with a loopback redirect_uri
  loopbackPort: 1455,      // redirect_uri: http://localhost:1455/auth/callback
});`}
          </Code>
          The listener binds both <code>127.0.0.1</code> and <code>::1</code> on that port, so a
          {" "}
          <code>localhost</code>{" "}
          redirect reaches it whichever address the browser tries (RFC 8252 §7.3). If another
          program holds the port on either address, the call rejects <code>port_in_use</code>{" "}
          before the browser opens: ask the user to quit the other program (often another sign-in
          tool for the same provider) and retry. RFC 8252 allows a fixed port, but a known port is
          easier for a local program to take first, so <code>state</code>{" "}
          and PKCE matter even more here.
        </li>
      </ul>
      <p>
        The runtime's local endpoint only answers a <code>POST</code>{" "}
        carrying the per-launch token it injects into the page (compared in constant time), from the
        app's own origin (over the in-process transport under denext&apos;s pinned runtime, the
        loopback origin under the stock one; see{" "}
        <a href="#desktop-security">Security model</a>), and it never logs the authorization or
        callback URL.
      </p>

      <h3 id="desktop-scheme-callback">A custom-scheme callback</h3>
      <p>
        Under denext's pinned runtime, the callback can come back to the app's own URL scheme
        instead, for a provider whose redirect allowlist holds it: give the authorization URL a{" "}
        <code>redirect_uri</code> with a scheme from <code>desktop.app.deepLinks</code> (or pass
        {" "}
        <code>callbackPrefix</code>{" "}
        when the provider redirects through its own server first). A loopback{" "}
        <code>redirect_uri</code> keeps the loopback flow above.
      </p>
      <Code lang="ts">
        {`// denext.config.ts → desktop: { app: { deepLinks: ["myapp"] }, capabilities: { authSession: true } }
import { openAuthSession } from "denext/mobile";

const base64url = (b: Uint8Array) =>
  btoa(String.fromCharCode(...b)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
const challenge = base64url(
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
);
const state = crypto.randomUUID();
const authorize = new URL("https://auth.example.com/authorize");
authorize.searchParams.set("redirect_uri", "myapp://auth/callback");
authorize.searchParams.set("code_challenge", challenge); // 43 characters, base64url
authorize.searchParams.set("code_challenge_method", "S256"); // mandatory here
authorize.searchParams.set("state", state);

const { url } = await openAuthSession(authorize.href, {
  callbackScheme: "myapp", // must be in desktop.app.deepLinks
  preferEphemeral: true, // macOS: a private sheet
  cancelOverlay: { message: "Finish signing in in your browser.", cancelLabel: "Cancel" },
});
// state is already checked; exchange new URL(url).searchParams.get("code") with the verifier`}
      </Code>
      <p>
        On macOS the custom-scheme sign-in runs in the OS's own auth session (
        <code>ASWebAuthenticationSession</code>{" "}
        through denext's pinned runtime): a sheet on the app's window that shares Safari's cookies
        (or not, with{" "}
        <code>preferEphemeral: true</code>, which also skips the "Wants to Use … to Sign In"
        prompt), closes itself when the provider redirects to the scheme, and rejects{" "}
        <code>cancelled</code>{" "}
        when the user closes it. Windows and Linux have no OS equivalent, so there the system
        browser opens and the callback comes back as a deep link, with the Cancel overlay above. The
        checks below apply to both. The custom scheme is not owned by anyone — any program of the
        user can register for it and receive the callback (RFC 8252 §8.6) — so every check fails
        closed:
      </p>
      <ul>
        <li>
          <code>callbackScheme</code> must be in <code>desktop.app.deepLinks</code>{" "}
          (<code>scheme_not_declared</code>).
        </li>
        <li>
          <strong>PKCE S256 is mandatory:</strong> the URL carries <code>code_challenge</code> and
          {" "}
          <code>code_challenge_method=S256</code>{" "}
          (<code>pkce_required</code>), each once, the challenge a 43-character base64url SHA-256.
          The only exception is an explicit <code>pkce: "not-applicable"</code> with a{" "}
          <code>reason</code>, for a provider that binds the callback another way, and then a{" "}
          <code>state</code>{" "}
          is required too (Clerk's native flow, below, is bound by the macOS sheet or by Clerk's own
          client nonce instead).
        </li>
        <li>
          The callback must match the <code>redirect_uri</code> (or{" "}
          <code>callbackPrefix</code>) exactly on scheme, host and path, and carry the URL's{" "}
          <code>state</code> (with <code>callbackPrefix</code>, the <code>state</code>{" "}
          option you pass; given both, they must agree). A callback with a missing or different{" "}
          <code>state</code>{" "}
          is dropped and the session keeps waiting. While the macOS sheet is up, only the sheet can
          finish the session: the same callback arriving as a deep link is dropped.
        </li>
        <li>
          Before the system browser opens, the runtime asks the OS who handles the scheme (the macOS
          sheet skips this: it catches its own callback, whoever handles the scheme's links). Nobody
          → it registers the app (never forcing) and checks again. Another app →{" "}
          <code>scheme_owned_by_other_app</code>, with that app in <code>err.handler</code>{" "}
          (for display; any program can write it). Fall back to the loopback flow, or ask the user
          and call <code>claimDeepLinkScheme(scheme)</code> from <code>denext/desktop/client</code>
          {" "}
          — only on an explicit user action, since the other app loses the scheme. It must run in
          that click (<code>user_activation_required</code>{" "}
          otherwise), and takes a scheme over at most once per launch (<code>claim_limit</code>).
          This check is advisory (a program can re-register at any time); PKCE and{" "}
          <code>state</code> are the defence. An unpackaged dev run cannot register (<code>
            scheme_not_registered
          </code>).
        </li>
        <li>
          One session at a time (<code>session_in_progress</code>), a 10-minute default timeout, and
          {" "}
          <code>signal</code>{" "}
          to cancel. The system browser on Windows and Linux reports no cancellation, so the Cancel
          overlay covers it there (<code>cancelOverlay</code>). The session belongs to the page that
          started it: reloading or leaving that page ends it, a navigation in another window does
          not, and only that page can cancel it. On macOS a cancel, the timeout or the page going
          away also closes the OS sheet.
        </li>
        <li>
          On macOS the sheet's callback is held to the same exact <code>redirect_uri</code> and{" "}
          <code>state</code>; one that ends anywhere else rejects <code>invalid</code>.
        </li>
        <li>
          The callback is consumed before deep-link routing: it never reaches{" "}
          <code>onDeepLink</code> or the router.
        </li>
      </ul>

      <h3 id="desktop-clerk">Clerk on Deno Desktop</h3>
      <p>
        <code>denext/desktop/clerk</code> fills the bridge <code>@clerk/electron</code>{" "}
        reads, so an app's <code>ClerkProvider</code> from <code>@clerk/electron/react</code> and
        {" "}
        <code>passkeys</code> from <code>@clerk/electron/passkeys</code>{" "}
        run unchanged in a Deno Desktop window. Call it from the{" "}
        <a href="#desktop-preload">preload</a>:
      </p>
      <Code lang="ts">
        {`// desktop/preload.ts
import { installClerkDesktopBridge } from "denext/desktop/clerk";
installClerkDesktopBridge({ passkeys: true });

// denext.config.ts
export default {
  desktop: {
    app: {
      identifier: "com.example.myapp",
      origin: "myapp://app", // the page origin Clerk's FAPI sees and allows
      deepLinks: ["myapp"], // OAuth comes back to myapp://app/
      singleInstance: true,
    },
    preload: "./desktop/preload.ts",
    capabilities: {
      secureStore: true, // the client JWT, in the OS keychain
      authSession: true,
      passkeys: { rpIds: ["clerk.example.com"] },
    },
  },
};`}
      </Code>
      <ul>
        <li>
          <code>window.__clerk_internal_electron</code> gets{" "}
          <code>exposeClerkBridge</code>'s shape: a <code>tokenCache</code> over{" "}
          <code>secureStore</code> (keys prefixed{" "}
          <code>clerk.</code>; in memory, with a warning, when <code>secure-store</code>{" "}
          is off or the OS store can&apos;t answer (<code>backend_unavailable</code> or{" "}
          <code>timeout</code>, such as a locked Linux keyring), so the session then lasts until the
          app quits) and an <code>oauthTransport</code> with{" "}
          <code>@clerk/electron</code>'s main-process semantics: the redirect is the page origin
          plus <code>/</code>{" "}
          (<code>myapp://app/</code>), one flow at a time, 3 minutes, resolved by a callback with
          that scheme, host and path — through the custom-scheme flow above, owner check included.
        </li>
        <li>
          The transport opens only Clerk's own pages: the instance's Frontend API, a Clerk domain,
          or the authorization page of a social provider Clerk offers (Google, GitHub, Apple,
          Microsoft, Facebook, Discord, GitLab, LinkedIn, X and the rest), each with its{" "}
          <code>redirect_uri</code> on Clerk's{" "}
          <code>/v1/oauth_callback</code>. Anything else is refused with the host named, so page
          script cannot show a lookalike sign-in page in the trusted auth sheet. A custom OIDC
          provider is added by host:{" "}
          <code>{'installClerkDesktopBridge({ oauthHosts: ["sso.example.com"] })'}</code>.
        </li>
        <li>
          When another app handles the scheme (an Electron build of the same app, say), macOS still
          signs in through its sheet. On Windows and Linux the callback would reach the other app,
          so the transport rejects <code>scheme_owned_by_other_app</code>{" "}
          with a message naming the fix: a "Make this app the handler" button that calls{" "}
          <code>claimDeepLinkScheme(scheme)</code>. Clerk has no fallback without the scheme: its
          native redirect allowlist takes <code>https://</code>{" "}
          or custom-scheme URLs, not a loopback one. <a href="/docs/examples">examples/clerk</a>
          {" "}
          shows the button.
        </li>
        <li>
          Add <code>myapp://app/</code>{" "}
          to the Clerk instance's allowed redirect URLs (Clerk dashboard → Native applications; on
          Windows and Linux the redirect also carries{" "}
          <code>?denext_nonce=…</code>, which a development instance accepts against that entry;
          whether a production instance does is not yet verified), and the origin{" "}
          <code>myapp://app</code> to its allowed origins (<code>allowed_origins</code>{" "}
          through the Backend API's{" "}
          <code>PATCH /v1/instance</code>). The second is required: the window sends the client JWT
          as <code>Authorization</code> and the WebView adds{" "}
          <code>Origin</code>, and the Frontend API refuses both together from an origin it does not
          allow ("Setting both the 'Origin' and 'Authorization' headers is forbidden").
        </li>
        <li>
          An app whose provider is <code>@clerk/nextjs</code>'s or <code>@clerk/react</code>'s{" "}
          <code>&lt;ClerkProvider&gt;</code> (the same component as on the web) passes{" "}
          <code>nativeClerk: true</code> (or <code>{"{ passkeys }"}</code>, the adapter from{" "}
          <code>@clerk/electron/passkeys</code>): the clerk-js instance that provider loads from the
          Frontend API is switched to native mode as <code>@clerk/electron/react</code>{" "}
          does with its bundled one — the client JWT from the token cache as{" "}
          <code>Authorization</code>, no cookies, <code>standardBrowser: false</code>{" "}
          and this bridge's OAuth transport. Leave it off with{" "}
          <code>@clerk/electron/react</code>. See{" "}
          <a href="https://github.com/Brainwires/denext/tree/main/examples/clerk">
            examples/clerk
          </a>: one Next.js-style app (<code>clerkMiddleware</code>,{" "}
          <code>&lt;ClerkProvider&gt;</code>,{" "}
          <code>auth()</code>) signing in on the web and in a Deno Desktop window.
        </li>
        <li>
          Clerk's OAuth URL carries no PKCE (it is the provider's), so the transport uses{" "}
          <code>pkce: "not-applicable"</code>: clerk-js redeems the callback's{" "}
          <code>rotating_token_nonce</code> with{" "}
          <code>signIn.reload()</code>, a request signed by this client's own client JWT on this
          client's sign-in. On Windows and Linux, where the callback comes back as a deep link that
          any program of the same user could also send, <code>getRedirectUrl()</code>{" "}
          adds a fresh 256-bit <code>denext_nonce</code>{" "}
          to the redirect URL for each sign-in, and only a callback that carries it back completes
          the sign-in: a forged one (no nonce, another nonce, or a replay of an earlier callback) is
          dropped, whether or not Clerk binds its own nonce to the client. The custom scheme is
          still used only when this app handles it, since the app that receives the real callback
          sees the nonce too. macOS needs no nonce: the OS sheet catches its own callback.
        </li>
        <li>
          <code>window.__clerk_internal_electron_passkeys</code> runs ceremonies through the{" "}
          <code>passkeys</code> capability (Touch ID / iCloud Keychain, Windows Hello).{" "}
          <code>rpIds</code>{" "}
          is required and must name the relying party your passkeys belong to (the instance's
          application domain, which is not the Frontend API host the publishable key encodes, so
          denext does not guess it); <code>passkeys: true</code>{" "}
          is a config error, and an empty list refuses every request.{" "}
          <code>denext desktop add passkeys --rp-id clerk.example.com</code> writes the list (repeat
          {" "}
          <code>--rp-id</code>{" "}
          for more; each must be a registrable domain, with no scheme, port or path, and a later run
          adds to the list); without it the capability is added with an empty list. The list is
          enforced twice: by the capability, and natively by the window&apos;s backend, which reads
          it from the packaged <code>laufey-launch.json</code>{" "}
          (<code>"passkeyRpIds"</code>) and refuses any other RP ID before the OS sees it. Under
          denext&apos;s runtime that file also carries{" "}
          <code>"strictPolicy": true</code>, so a launch file without the list fails closed: every
          ceremony is <code>invalid_rp</code>. <code>denext doctor</code> and{" "}
          <code>denext desktop doctor</code> flag passkeys enabled with no{" "}
          <code>rpIds</code>. On macOS the app's signature needs the{" "}
          <code>com.apple.developer.associated-domains</code> entitlement{" "}
          (<code>webcredentials:&lt;rp-id&gt;</code>) with a provisioning profile, and the RP's{" "}
          <code>apple-app-site-association</code> must list{" "}
          <code>&lt;TeamID&gt;.&lt;bundle id&gt;</code>
          ; otherwise every request is <code>invalid_rp</code>{" "}
          (<a href="#desktop-macos-profile">sign it with the profile and entitlement</a>
          through{" "}
          <code>desktop.macos</code>). Then the bridge stops offering native passkeys for that
          launch (Clerk hides them; a custom-scheme page cannot use the webview's WebAuthn either)
          and continues a passkey sign-in in the system browser through Clerk's hosted pages (<code>
            startClerkBrowserSignIn
          </code>: <code>@clerk/expo</code>'s hosted-auth protocol, with <code>state</code>{" "}
          and S256 PKCE bound to this page), where the RP's own domain makes passkeys work.{" "}
          <code>passkeyFallback: "none"</code> turns that off.
        </li>
        <li>
          Linux has no OS passkey API. Under denext&apos;s runtime the window signs in natively with
          USB security keys (FIDO2 / U2F through libwebauthn, which ships beside the host):{" "}
          <code>capabilities()</code> reports <code>securityKeys</code> (and{" "}
          <code>appCapabilities().passkeys</code> <code>"security-keys"</code>, or <code>null</code>
          {" "}
          with the reason), and Clerk signs in with them (a registration that asks for a platform
          authenticator, as Clerk's do, is refused{" "}
          <code>not_supported</code>: Linux has none). Otherwise (an older runtime, or a host
          without the library) it reports none, Clerk does not offer them, and the hosted browser
          sign-in is the way to use one.
        </li>
        <li>
          On macOS the first passkey request after login can take noticeably longer than later ones:
          about 0.5 s on Apple silicon and up to 2.5 s on Intel, measured on fresh CI machines. It
          does not depend on the window backend. macOS starts its AuthenticationServices agent on
          demand for that first request; later requests, from any app while the agent is running,
          start in a few milliseconds. Your page stays responsive the whole time. Don&apos;t put a
          short timeout on the first ceremony, and show your own pending state if you start one
          without a user gesture.
        </li>
      </ul>

      <h3 id="desktop-webauthn-provider">The app as a WebAuthn provider</h3>
      <p>
        A desktop app can answer the WebAuthn ceremonies its own pages start, the way a browser
        extension or a password manager does: every <code>navigator.credentials.create()</code> /
        {" "}
        <code>.get()</code> in the app&apos;s windows and in its{" "}
        <a href="#desktop-web-views">embedded web views</a>, for any relying party, reaches a
        handler in <code>desktop.ts</code>{" "}
        after the window engine has made the browser&apos;s checks (a secure context, the document's
        origin, the RP ID against it and the Public Suffix List, the timeout). Pass{" "}
        <code>runDesktop({"{ webAuthnProvider: { handler, platform?, conditional? } }"})</code>, or
        install one later with <code>setWebAuthnProvider(handler, options?)</code> on{" "}
        <code>runDesktop</code>&apos;s result or <code>host.setWebAuthnProvider(…)</code>{" "}
        in an extension. There is one provider per app: a later call, from anywhere, replaces the
        earlier one (its pending ceremonies are refused <code>NotAllowedError</code> and their{" "}
        <code>signal</code> aborts), and <code>null</code> removes it.
      </p>
      <Code lang="ts">
        {`import { authenticator, runDesktop } from "denext/desktop";

const caps = await authenticator.capabilities(); // asks the OS: once, at start-up
await runDesktop({
  importMetaUrl: import.meta.url,
  webAuthnProvider: {
    platform: caps.userVerification && caps.keys,
    handler: async (request) => {
      if (request.kind !== "get") return { type: "fallthrough" };
      const credential = await myVault.assert(request, request.signal); // your own store
      return credential
        ? { type: "credential", credential }
        : { type: "error", name: "NotAllowedError" };
    },
  },
});`}
      </Code>
      <ul>
        <li>
          The request is the engine&apos;s: <code>kind</code> (<code>"create"</code> /{" "}
          <code>"get"</code>), <code>origin</code>, <code>topOrigin</code>, <code>rpId</code>,{" "}
          <code>clientDataJSON</code> and <code>clientDataHash</code> (unpadded base64url; sign over
          {" "}
          <code>authenticatorData || clientDataHash</code>), <code>mediation</code>,{" "}
          <code>timeout</code>, the page&apos;s <code>options</code>{" "}
          (<code>PublicKeyCredentialCreationOptionsJSON</code> /{" "}
          <code>PublicKeyCredentialRequestOptionsJSON</code>), the runtime&apos;s numeric{" "}
          <code>windowId</code> / <code>webviewId</code>, and a <code>signal</code>{" "}
          that aborts when the ceremony ends unanswered (the page aborted or navigated, the view
          closed, the timeout passed, the provider was replaced). denext adds{" "}
          <code>request.window</code>, the window&apos;s own id (<code>"main"</code>,{" "}
          <code>"panel"</code>, the id <code>windows.open</code> returned, as{" "}
          <code>onWillNavigate</code>&apos;s{" "}
          <code>event.window</code>), and for a web view&apos;s page{" "}
          <code>request.webView</code>, the view&apos;s id as <code>createWebView</code> reports it.
        </li>
        <li>
          The handler answers <code>{'{ type: "credential", credential }'}</code> (a{" "}
          <code>RegistrationResponseJSON</code> /{" "}
          <code>AuthenticationResponseJSON</code>, which the engine checks before the page sees it),
          {" "}
          <code>{'{ type: "error", name }'}</code> (<code>NotAllowedError</code>,{" "}
          <code>InvalidStateError</code>, <code>NotSupportedError</code>,{" "}
          <code>SecurityError</code>, <code>AbortError</code>, <code>ConstraintError</code>) or{" "}
          <code>{'{ type: "fallthrough" }'}</code>, which hands the ceremony to the engine&apos;s
          own authenticators as if no provider were installed. A throw, a rejection or another shape
          is <code>NotAllowedError</code>. <code>platform: true</code> makes the pages&apos;{" "}
          <code>isUserVerifyingPlatformAuthenticatorAvailable()</code> resolve <code>true</code>;
          {" "}
          <code>conditional: true</code> answers <code>mediation: "conditional"</code>{" "}
          requests (passkey autofill).
        </li>
        <li>
          It needs a Deno Desktop runtime with the hook (one with{" "}
          <code>Deno.desktop.setWebAuthnProvider</code>; <code>runtimeHasWebAuthnProvider()</code>
          {" "}
          from <code>denext/desktop</code>{" "}
          tells) on a window engine that calls it: WebKitGTK, WKWebView and WebView2, never CEF.
          {" "}
          <code>setWebAuthnProvider</code> returns whether it will be called. Elsewhere it returns
          {" "}
          <code>false</code>, nothing throws, and the pages keep the engine&apos;s own WebAuthn.
        </li>
        <li>
          <strong>Security.</strong> <code>origin</code>, <code>topOrigin</code>, <code>rpId</code>,
          {" "}
          <code>clientDataJSON</code> and <code>clientDataHash</code>{" "}
          come from the engine, never from the page: decide on them, and only them.{" "}
          <code>options.extensions</code> and <code>options.hints</code>{" "}
          are the page&apos;s own, untrusted input. Never log a request (it carries the challenge
          and the client data), a credential, a signature or key material; denext logs none of them,
          and a handler&apos;s throw is answered without being logged.
        </li>
      </ul>

      <h3 id="desktop-autofill">The autofill hook</h3>
      <p>
        A desktop app can be the password manager of its own pages: the login forms of its windows
        and of its <a href="#desktop-web-views">embedded web views</a> report to a handler in{" "}
        <code>desktop.ts</code>, and the runtime draws the key icon and the account chooser and
        fills the fields; the handler only decides. Pass{" "}
        <code>runDesktop({"{ autofill: { handler } }"})</code>, or install one later with{" "}
        <code>setAutofillHandler(handler)</code> on <code>runDesktop</code>&apos;s result or{" "}
        <code>host.setAutofillHandler(…)</code>{" "}
        in an extension. There is one handler per app: a later call, from anywhere, replaces the
        earlier one (the events it has not answered are answered <code>none</code>), and{" "}
        <code>null</code> removes it.
      </p>
      <Code lang="ts">
        {`import { runDesktop } from "denext/desktop";

const app = await runDesktop({
  importMetaUrl: import.meta.url,
  autofill: {
    handler: async (event) => {
      if (event.kind === "form-found") {
        const accounts = await vault.accountsFor(event.frame.origin); // your own store
        const fields = event.forms.flatMap((f) => f.fields.map((x) => x.id));
        return { kind: "offer", fields, accounts, generate: true };
      }
      if ((event.kind === "pick" || event.kind === "key-icon") && event.userActivation) {
        return { kind: "fill", values: await vault.valuesFor(event) };
      }
      if (event.kind === "submit") await vault.offerToSave(event.frame.origin, event.values);
    },
  },
});
app.onAutofillRefused(({ kind, answer }) => console.warn("refused", answer, "to", kind));`}
      </Code>
      <ul>
        <li>
          The event is the engine&apos;s: <code>kind</code> (<code>"form-found"</code>{" "}
          with the page&apos;s <code>forms</code>, <code>"focus"</code>, <code>"key-icon"</code>
          {" "}
          (a field&apos;s key icon clicked), <code>"pick"</code>{" "}
          (a chooser entry picked: an account&apos;s <code>id</code> or <code>"generate"</code>),
          {" "}
          <code>"submit"</code> with the form&apos;s <code>values</code>), <code>partition</code>,
          {" "}
          <code>frame</code> (<code>origin</code>, <code>topOrigin</code>,{" "}
          <code>sameOriginWithAncestors</code>) and the runtime&apos;s numeric <code>windowId</code>
          {" "}
          / <code>webviewId</code>. denext adds <code>event.window</code>{" "}
          (the window&apos;s own id, as <code>onWillNavigate</code>&apos;s{" "}
          <code>event.window</code>) and, for a web view&apos;s page,{" "}
          <code>event.webView</code>, the view&apos;s id as <code>createWebView</code>{" "}
          reports it. Events carry origins only, never the page&apos;s URL.
        </li>
        <li>
          The handler answers <code>{`{ kind: "offer", fields, accounts, generate? }`}</code> (to
          {" "}
          <code>"form-found"</code> /{" "}
          <code>"focus"</code>: a key icon on each field, a chooser of the accounts&apos; labels; no
          values), <code>{`{ kind: "fill", values }`}</code> (to a <code>"key-icon"</code> /{" "}
          <code>"pick"</code> whose <code>userActivation</code> is true),{" "}
          <code>{`{ kind: "none" }`}</code> (clears the offers) or{" "}
          <code>undefined</code>. A throw or another shape is no answer; a <code>"submit"</code>
          {" "}
          takes none. An answer the event can&apos;t take is refused and reported to{" "}
          <code>onAutofillRefused(fn)</code> (on{" "}
          <code>runDesktop</code>&apos;s result and an extension&apos;s host) as{" "}
          <code>{`{ id, kind, answer }`}</code>.
        </li>
        <li>
          It needs a Deno Desktop runtime with the hook (<code>runtimeHasAutofill()</code> from{" "}
          <code>denext/desktop</code>{" "}
          tells) on a window engine that runs it: WKWebView (macOS) and WebKitGTK (Linux), never
          WebView2 or CEF. <code>setAutofillHandler</code>{" "}
          returns whether it will be called; elsewhere it returns <code>false</code>{" "}
          and nothing throws. <code>autofillCapabilities()</code> from <code>denext/desktop</code>
          {" "}
          says whether the hook&apos;s script runs in an isolated world (page script can neither
          fake events nor read offers and fills) and which frames&apos; forms it reports (all{" "}
          <code>false</code> where it never fires).
        </li>
        <li>
          <strong>Security.</strong> Values reach the handler only at submit (<code>"submit"</code>
          {" "}
          is the one event that carries them), and a <code>fill</code>{" "}
          is accepted only after a trusted click (<code>userActivation</code> true); never fill on
          {" "}
          <code>"form-found"</code> or <code>"focus"</code>. Decide on <code>frame.origin</code> /
          {" "}
          <code>frame.topOrigin</code>, which come from the engine, and be careful with a frame
          whose <code>sameOriginWithAncestors</code> is{" "}
          <code>false</code>. Never log an event or an answer: a <code>"submit"</code> and a{" "}
          <code>fill</code> carry passwords. denext logs none of them.
        </li>
      </ul>
      <table class="table">
        <thead>
          <tr>
            <th>Engine</th>
            <th>Autofill hook</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>WKWebView (macOS)</td>
            <td>yes, in an isolated world; cross-origin frames reported too</td>
          </tr>
          <tr>
            <td>WebKitGTK (Linux)</td>
            <td>yes, in an isolated world</td>
          </tr>
          <tr>
            <td>WebView2 (Windows)</td>
            <td>
              no (<code>setAutofillHandler</code> returns <code>false</code>)
            </td>
          </tr>
          <tr>
            <td>CEF</td>
            <td>
              no (<code>setAutofillHandler</code> returns <code>false</code>)
            </td>
          </tr>
        </tbody>
      </table>

      <h3 id="desktop-fedcm">FedCM (sign in with an identity provider)</h3>
      <p>
        A desktop app can be the browser UI of FedCM in its{" "}
        <a href="#desktop-web-views">embedded web views</a>: a page&apos;s{" "}
        <code>{`navigator.credentials.get({ identity: { providers: [...] } })`}</code>{" "}
        is carried out by the runtime, which makes every request to the identity provider itself
        (its config, the accounts list, the client metadata, the token), with the view&apos;s
        cookies and under FedCM&apos;s privacy rules: the provider doesn&apos;t learn which site
        asked before the user picks an account, and the site learns nothing until then. The app only
        shows the account chooser and answers. Pass{" "}
        <code>runDesktop({"{ fedcm: { handler } }"})</code>, or install one later with{" "}
        <code>setFedcmHandler(handler)</code> on <code>runDesktop</code>&apos;s result or{" "}
        <code>host.setFedcmHandler(…)</code>{" "}
        in an extension. There is one handler per app: a later call, from anywhere, replaces the
        earlier one (the requests it has not answered are cancelled), and <code>null</code>{" "}
        removes it; without a handler a page&apos;s request rejects <code>NotAllowedError</code>
        {" "}
        before anything is fetched.
      </p>
      <Code lang="ts">
        {`import { runDesktop } from "denext/desktop";

const app = await runDesktop({
  importMetaUrl: import.meta.url,
  fedcm: {
    handler: (request) => {
      if (request.kind === "signin-needed") {
        // The provider has no signed-in account: open its login page in a tab of the same
        // partition, then ask again once (canRetry) or give up.
        openLoginTab(request.loginUrl, request.partition, () =>
          request.respond(request.canRetry ? { retry: true } : { cancel: true }));
        return; // answered later
      }
      chooser.show(request.id, request.idp, request.accounts, (accountId) =>
        request.respond(accountId ? { accountId } : { cancel: true }));
    },
  },
});
app.onFedcmCancel(({ id }) => chooser.close(id)); // the page aborted, navigated or closed`}
      </Code>
      <ul>
        <li>
          The request is the engine&apos;s: <code>kind</code> (<code>"choose"</code>{" "}
          with the provider&apos;s <code>accounts</code>, or <code>"signin-needed"</code> with{" "}
          <code>loginUrl</code> and <code>canRetry</code>), <code>rp</code> (the page&apos;s{" "}
          <code>origin</code> and <code>topOrigin</code>), <code>idp</code> (its{" "}
          <code>configURL</code>, <code>origin</code>{" "}
          and, when the provider gave them, name, icon, brand color and the site&apos;s terms and
          privacy links), <code>mode</code>, <code>context</code>,{" "}
          <code>partition</code>, the runtime&apos;s numeric <code>windowId</code> /{" "}
          <code>webviewId</code> and <code>respond(answer)</code>. denext adds{" "}
          <code>request.window</code> (the window&apos;s own id) and{" "}
          <code>request.webView</code>, the view&apos;s id as <code>createWebView</code> reports it.
        </li>
        <li>
          The handler returns <code>{`{ accountId, disclosureTextShown? }`}</code>{" "}
          (one of the offered accounts; <code>disclosureTextShown: true</code>{" "}
          when the app showed the site&apos;s terms and privacy links for a new account),{" "}
          <code>{`{ retry: true }`}</code> (a <code>"signin-needed"</code> request while{" "}
          <code>canRetry</code> is true: the accounts are fetched again and a new request follows),
          {" "}
          <code>{`{ cancel: true }`}</code> (the page&apos;s promise rejects{" "}
          <code>NotAllowedError</code>) or <code>undefined</code>, leaving the request to{" "}
          <code>request.respond()</code>{" "}
          later. A throw cancels. An answer the request doesn&apos;t take is refused and reported to
          {" "}
          <code>onFedcmRefused(fn)</code> as{" "}
          <code>{`{ id, kind }`}</code>; the request still waits, so <code>respond()</code>{" "}
          may answer again. A request the page ends first reaches <code>onFedcmCancel(fn)</code>
          {" "}
          (<code>{`{ id }`}</code>): close its chooser. Both subscriptions are on{" "}
          <code>runDesktop</code>&apos;s result and an extension&apos;s host.
        </li>
        <li>
          It needs a Deno Desktop runtime with the hook (<code>runtimeHasFedcm()</code> from{" "}
          <code>denext/desktop</code>{" "}
          tells) on a window engine that runs it: WKWebView (macOS) and WebKitGTK (Linux), never
          WebView2 or CEF. <code>setFedcmHandler</code>{" "}
          returns whether it will be called; elsewhere it returns <code>false</code>{" "}
          and nothing throws. <code>fedcmCapabilities()</code>{" "}
          says whether the page&apos;s requests reach the runtime through an isolated script world,
          where the page can&apos;t forge its origin or user activation (all <code>false</code>{" "}
          where FedCM never reaches the handler).
        </li>
        <li>
          <strong>Privacy and security.</strong> The runtime never fetches an account&apos;s{" "}
          <code>pictureUrl</code> or the provider&apos;s{" "}
          <code>iconUrl</code>: an app that shows them fetches them itself, without credentials.
          Decide on <code>rp.origin</code> /{" "}
          <code>rp.topOrigin</code>, which come from the engine. Never log a request (it carries the
          user&apos;s accounts) or an answer; denext logs neither.
        </li>
      </ul>

      <h3 id="desktop-platform-authenticator">The platform authenticator</h3>
      <p>
        To be a real authenticator behind that provider (the <code>UV</code>{" "}
        flag set because the OS verified the user, a key that never leaves the machine),{" "}
        <code>authenticator</code> from <code>denext/desktop</code> (and{" "}
        <code>host.authenticator</code> in an extension, the same object) reaches the OS:{" "}
        <code>capabilities()</code>,{" "}
        <code>verifyUser({"{ prompt, polkitAction?, timeoutMs?, window? }"})</code>{" "}
        (Touch ID or the account password on macOS, Windows Hello, polkit&apos;s agent on Linux;
        resolves <code>{"{ result, reason? }"}</code>, <code>result</code> one of{" "}
        <code>"verified"</code>, <code>"cancelled"</code>, <code>"unavailable"</code>,{" "}
        <code>"failed"</code>) and ECDSA P-256 keys named by a tag the app picks:{" "}
        <code>keys.create(tag, {"{ requireUserVerification?, hardwareOnly? }"})</code>,{" "}
        <code>
          keys.sign(tag, data, {"{ format?, prompt?, polkitAction?, timeoutMs?, window? }"})
        </code>{" "}
        (a DER signature by default, what a WebAuthn ES256 <code>signature</code> is),{" "}
        <code>keys.get</code>, <code>keys.delete</code> and{" "}
        <code>keys.list(prefix?)</code>. A key document carries its <code>publicKey</code> and the
        {" "}
        <code>cosePublicKey</code> a registration&apos;s attested credential data needs.{" "}
        <code>window</code>{" "}
        is denext&apos;s window id; the prompt belongs to that window where the OS has one (Windows
        Hello&apos;s dialog), and absent, or naming a window that is not open, it goes to the
        app&apos;s foreground window.
      </p>
      <Code lang="ts">
        {`import { authenticator } from "denext/desktop";

const key = await authenticator.keys.create("vault.default", { requireUserVerification: true });
// key.protection: "secure-enclave" | "tpm" | "software"
const signature = await authenticator.keys.sign("vault.default", authDataAndHash, {
  prompt: "Sign in to example.com",
  window: "main",
});`}
      </Code>
      <ul>
        <li>
          It needs a Deno Desktop runtime that has <code>Deno.desktop.authenticator</code>{" "}
          (<code>runtimeHasAuthenticator()</code>{" "}
          tells) on the WebView backend. Elsewhere (CEF, an older runtime, a sidecar&apos;s child)
          {" "}
          <code>capabilities()</code> reports everything <code>false</code> with a{" "}
          <code>reason</code>, <code>verifyUser()</code> resolves{" "}
          <code>{'{ result: "unavailable", reason }'}</code>, and every key call rejects with an
          {" "}
          <code>unsupported</code>{" "}
          <code>DesktopCapError</code>. The runtime&apos;s own errors pass through:{" "}
          <code>Deno.errors.NotFound</code>, <code>AlreadyExists</code> (a tag is never replaced),
          {" "}
          <code>NotSupported</code> (no Secure Enclave for{" "}
          <code>hardwareOnly</code>, no Secret Service, a locked keyring), an{" "}
          <code>AbortError</code> when the user dismissed the verification, an <code>Error</code>
          {" "}
          for a failed OS call.
        </li>
        <li>
          No <code>denext desktop add</code>{" "}
          capability enables it, and packaging bakes no permission for it: the runtime needs none.
          {" "}
          <code>capabilities()</code>{" "}
          asks the OS and may take a few seconds; call it once at start-up. On Linux user
          verification goes through a polkit action the app installs (<code>polkitAction</code>);
          without one <code>verifyUser()</code> is <code>"unavailable"</code>.
        </li>
        <li>
          <strong>Software keys versus hardware.</strong> A <code>"secure-enclave"</code> or{" "}
          <code>"tpm"</code> key never leaves the hardware (<code>hardwareOnly: true</code>{" "}
          refuses anything else). A <code>"software"</code>{" "}
          key (the Keychain, the Windows Software Key Storage Provider, the Secret Service on Linux)
          is kept from other apps, not from code running in the app&apos;s own process.{" "}
          <code>userVerification: "os"</code>{" "}
          means the OS refuses the key until the user is verified; <code>"app"</code>{" "}
          means the runtime verifies the user before each signature, a promise of the app, not of
          the hardware. On macOS a rebuilt unsigned or ad-hoc signed app is another app to the login
          keychain. Never log the data you sign, a signature or a key.
        </li>
      </ul>

      <h2 id="desktop-updates">Desktop UI self-updates</h2>
      <p>
        <code>denext/desktop/updater</code> does for a Deno Desktop app what{" "}
        <a href="/docs/mobile#over-the-air-ui-updates">OTA</a>{" "}
        does for a phone: it pulls a newer signed UI (the export the window serves) without a new
        app build. It updates the UI only, never the binary: the code-signed bundle is left
        untouched, and the verified files go to an overlay in the app-support directory (macOS{" "}
        <code>~/Library/Application Support/&lt;appId&gt;/ui-updates</code>, Linux{" "}
        <code>$XDG_DATA_HOME</code> or <code>~/.local/share/&lt;appId&gt;/ui-updates</code>, Windows
        {" "}
        <code>%APPDATA%\&lt;appId&gt;\ui-updates</code>, or <code>dataDir</code>). A change to{" "}
        <code>desktop.ts</code>, its Deno-side code, or the denext runtime needs a new binary, which
        a <a href="#desktop-app-updates">full-app self-update</a> delivers.
      </p>
      <p>
        The simplest setup is the config: <code>desktop.update.ui</code>{" "}
        (<code>{"{ feedUrl, publicKey }"}</code>, and <code>desktop.app.identifier</code>{" "}
        names the folder) makes the generated <code>desktop.ts</code> serve the overlay, and{" "}
        <code>denext desktop add updates</code> lets the page install one with{" "}
        <code>applyUpdates()</code> from{" "}
        <a href="/docs/updates">
          <code>denext/updates</code>
        </a>{" "}
        (a newer full app when one is on offer, else the overlay, with progress). The feed&apos;s
        host joins the packaged app&apos;s <code>--allow-net</code>.
      </p>
      <p>
        By hand, pass the same config to <code>runDesktop({"{ updater }"})</code>{" "}
        and to the update calls. All of them run in the Deno process (<code>desktop.ts</code>), not
        in the page:
      </p>
      <Code lang="ts">
        {`import config from "./.deno-desktop/config.json" with { type: "json" };
import { resolveDesktopCapabilities, runDesktop } from "denext/desktop";
import {
  applyDesktopUpdate,
  checkForDesktopUpdate,
  type DesktopUpdaterConfig,
  prepareDesktopUpdate,
} from "denext/desktop/updater";

const updater: DesktopUpdaterConfig = {
  feedUrl: "https://updates.example.com/desktop-ui", // serves the signed export
  publicKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE…", // the contents of ota.key.pub
  appId: "com.example.app",
};

await runDesktop({
  importMetaUrl: import.meta.url,
  ...(await resolveDesktopCapabilities(config, { base: import.meta.url })),
  updater,
});

// Stage a newer UI in the background; the window switches to it at the next launch.
try {
  const update = await checkForDesktopUpdate(updater);
  if (update.available) {
    const staged = await prepareDesktopUpdate(updater);
    await applyDesktopUpdate(staged.version, updater);
  }
} catch (err) {
  console.error("UI update failed:", err); // a DesktopUpdateError with a .code
}`}
      </Code>
      <ul>
        <li>
          <code>checkForDesktopUpdate(config)</code> fetches{" "}
          <code>{"${feedUrl}/_denext/ota.json"}</code>, verifies it, and resolves{" "}
          <code>{"{ available: false }"}</code> for the running version, else{" "}
          <code>available: true</code> with <code>version</code>, <code>required</code> and{" "}
          <code>notes</code>.
        </li>
        <li>
          <code>prepareDesktopUpdate(config)</code>{" "}
          downloads every file into a staging directory (copying the unchanged ones from the active
          overlay), checks each SHA-256, and resolves{" "}
          <code>{"{ version, required, notes }"}</code>. Any failure discards the staging directory.
        </li>
        <li>
          <code>applyDesktopUpdate(version, config)</code>{" "}
          re-verifies the staged files, the sequence and the expiry, flips the active pointer with
          an atomic rename, and deletes any other staged version. The page that is running keeps
          running; the next launch serves the new UI.
        </li>
        <li>
          <code>desktopUpdateStatus(config)</code> reports <code>current</code>,{" "}
          <code>pending</code>, <code>staged</code>, <code>rejected</code> and{" "}
          <code>highestSequence</code>; <code>desktopUpdateReset(config)</code>{" "}
          deletes the overlay and its state and goes back to the bundled export.
        </li>
      </ul>
      <p>
        <strong>Signing.</strong>{" "}
        The feed is the mobile OTA format, signed with the same ECDSA P-256 keys and tools:{" "}
        <code>denext ota keygen</code>, then <code>denext ota manifest out --sign ota.key</code> (or
        {" "}
        <code>DENEXT_OTA_SIGNING_KEY</code>), served by <code>createOtaHandler</code>{" "}
        or any server that follows the{" "}
        <a href="/docs/mobile#over-the-air-ui-updates">OTA serving rules</a>. <code>publicKey</code>
        {" "}
        takes the base64 SPKI from <code>ota.key.pub</code> or a <code>PUBLIC KEY</code>{" "}
        PEM, and a signature is always required: an unsigned manifest is refused (
        <code>unsigned</code>), and so is one that does not verify (<code>signature</code>) or whose
        {" "}
        <code>version</code>{" "}
        does not match its file list (<code>integrity</code>). The updater sends no request headers,
        so the feed cannot sit behind the app's auth; it honours <code>HTTPS_PROXY</code> /{" "}
        <code>NO_PROXY</code>.
      </p>
      <p>
        <strong>The sequence only moves forward.</strong> A manifest whose <code>sequence</code>
        {" "}
        is not strictly greater than the highest one accepted, or that has none after a sequenced
        release, is refused (<code>downgrade</code>), so every release needs a new sequence (the
        default Unix time does that). The bundled export's own manifest sequence is the floor before
        any overlay was accepted, so an overlay older than the UI the app ships is refused. That is
        why <code>denext desktop package</code> refuses an app with <code>desktop.update.ui</code>
        {" "}
        whose export has no <code>_denext/ota.json</code> with a{" "}
        <code>sequence</code>: stamp a signed one with <code>spa.ota: true</code> and{" "}
        <code>DENEXT_OTA_SIGNING_KEY</code>, or run{" "}
        <code>denext ota manifest out --sign ota.key</code> after the export.
      </p>
      <p>
        <strong>Releases expire.</strong> <code>denext ota manifest --sign</code> stamps a signed
        {" "}
        <code>expiresAt</code> (30 days, or <code>--expires-in</code> /{" "}
        <code>--expires-at</code>). From then on <code>checkForDesktopUpdate</code> and{" "}
        <code>prepareDesktopUpdate</code>{" "}
        refuse the manifest (<code>expired</code>), even when it names the overlay already running,
        so a feed stuck on an old release is reported instead of read as "no update"; re-sign the
        live release before then. An app whose bundled export's manifest carries an expiry also
        refuses a release without one (<code>expired</code>); one bundled by older tooling keeps
        taking them.
      </p>
      <p>
        <strong>The export is for this OS.</strong> A manifest that names another target (
        <a href="/docs/platform-files#over-the-air-updates">platform-specific files</a>) is refused
        (<code>platform_mismatch</code>); the updater sends its OS (or the updater config&apos;s
        {" "}
        <code>platform</code>) as <code>x-denext-ota-platform</code>, so a{" "}
        <code>{"createOtaHandler({ platforms })"}</code> feed serves each OS its own export.
      </p>
      <p>
        <strong>The release is for this app.</strong> With <code>desktop.app.identifier</code>{" "}
        set (which <code>desktop.update.ui</code> requires, and <code>runDesktop</code>{" "}
        passes as the updater&apos;s <code>appId</code>), a manifest must name the app in its signed
        {" "}
        <code>appId</code> (its own{" "}
        <code>appSignature</code>, payload v5): another app&apos;s release, or one that names no
        app, is refused (<code>app_mismatch</code>), so a signing key shared by several apps cannot
        move one app&apos;s UI onto another. A signed desktop <code>spa.ota</code> export stamps
        {" "}
        <code>desktop.app.identifier</code>; for a manifest written by{" "}
        <code>denext ota manifest</code>, pass <code>--app-id &lt;identifier&gt; --sign</code>.
      </p>
      <p>
        <strong>Tied to the app it was installed over.</strong>{" "}
        The overlay folder records which bundled export the overlay belongs to (the export&apos;s
        stamped version, else its <code>index.html</code>{" "}
        hash). When the app itself is replaced (a full-app update, a reinstall), the next launch
        drops every overlay and staged version and serves the new app&apos;s own UI.
      </p>
      <p>
        <strong>Verified on every launch and every read.</strong>{" "}
        Each launch checks the active overlay again: its manifest&apos;s signature, every
        file&apos;s SHA-256, and that the folder holds nothing else (an extra file or a symbolic
        link fails). The window then reads each overlay file through the updater, which checks it
        against the manifest when it is served: hashed the first time, and again whenever the
        file&apos;s inode, size or change time moves. So a file another program adds or edits in the
        overlay folder is never served, and the <code>desktop.preload</code>{" "}
        comes only from a file the manifest lists. An overlay that fails is rolled back like one
        that failed to boot (<code>rejected</code>, its folder deleted) and the bundled UI is
        served; a read error (a permission, I/O) skips it for that launch only. The overlay folder,
        a custom <code>dataDir</code> included, is out of reach of the page&apos;s <code>fs</code>,
        {" "}
        <code>shell</code> and <code>window</code>{" "}
        capabilities. A server of your own takes the overlay from{" "}
        <code>openDesktopUi(bundledOut, config)</code> and reads its files with{" "}
        <code>overlay.read(path)</code>, not from its folder.
      </p>
      <p>
        <strong>Rollback.</strong> An applied version starts{" "}
        <em>pending</em>. The next launch serves it once and arms a boot marker; the script{" "}
        <code>runDesktop</code>{" "}
        injects into the page then sends a boot beacon when the page has loaded (a <code>POST</code>
        {" "}
        to <code>/_denext/desktop/booted</code>{" "}
        with the per-launch token), and that confirms it. If the app dies or quits before the
        beacon, the launch after rolls back to the previous overlay or the bundled export before
        serving anything, deletes the bad version, and refuses it (<code>rejected</code>, until{" "}
        <code>desktopUpdateReset</code>) along with its sequence. Unlike mobile, a pending version
        gets one trial launch.
      </p>

      <h2 id="desktop-app-updates">Full-app self-updates</h2>
      <p>
        When the binary itself changes (<code>desktop.ts</code>, its Deno-side code, the runtime),
        the whole signed app is replaced: the macOS{" "}
        <code>.app</code>, the Windows or Linux app directory, or a Linux AppImage. Nothing is
        patched in place, because changing a file inside a signed bundle breaks its code signature
        and notarization. It needs denext&apos;s pinned Deno Desktop runtime (<code>
          Deno.desktop.updater
        </code>), and every update is signed: there is no unsigned path.
      </p>
      <p>
        The calls below run in the Deno process. To let the page run them (an &quot;Update&quot;
        button with a progress bar), add <code>denext desktop add updates</code> and call{" "}
        <code>applyUpdates()</code> from{" "}
        <a href="/docs/updates">
          <code>denext/updates</code>
        </a>: it checks, downloads (reporting the percentage), and installs and relaunches, with
        every check below still made by the runtime.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
desktop: {
  app: { identifier: "com.example.app" }, // every manifest names the app it is for
  update: {
    publicKey: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE…", // ota.key.pub: baked into the app
    manifestUrl: "https://updates.example.com/myapp/app-update.json", // added to --allow-net
    hosts: ["cdn.example.com"], // other download hosts (the archive's, a redirect's): --allow-net too
    // autoConfirm: false, // confirm yourself (default: confirmed once the window has loaded)
  },
},`}
      </Code>
      <Code lang="ts">
        {`// desktop.ts (the Deno process)
import {
  checkForAppUpdate,
  downloadAppUpdate,
  installAppUpdateAndRelaunch,
} from "denext/desktop/updater";

const updates = { manifestUrl: "https://updates.example.com/myapp/app-update.json" };
const found = await checkForAppUpdate(updates);
if (found.available) {
  await downloadAppUpdate(updates, { onProgress: (p) => console.log(p.transferred, p.total) });
  // Stops the app's sidecars (detached ones too) and waits, then quits; the new version starts.
  await installAppUpdateAndRelaunch();
}`}
      </Code>
      <p>
        <strong>Publishing.</strong> Make the key pair once with <code>denext ota keygen</code>{" "}
        (the over-the-air UI updates&apos; key: one signing key per app). After packaging each
        platform, run{" "}
        <code>
          denext desktop publish-update --artifact dist/MyApp.app --url-base
          https://updates.example.com/myapp/
        </code>{" "}
        with <code>--key ota.key</code> or{" "}
        <code>DENEXT_OTA_SIGNING_KEY</code>: it writes the archive and a signed{" "}
        <code>app-update.json</code>, adding each platform of the same version to it (an existing
        manifest for that version must verify against the same key first, or it refuses rather than
        re-sign entries nobody checked). Upload both. The version comes from deno.json, the
        identifier from <code>desktop.app.identifier</code>, the platform key (<code>
          &lt;rust target&gt;-&lt;webview|cef&gt;
        </code>, <code>-appimage</code> for an AppImage) from the artifact;{" "}
        <code>--min-version</code> marks older versions as <code>required</code>,{" "}
        <code>--notes</code>{" "}
        sets the release notes. The artifact must have been packaged as the version you publish: it
        reads the version compiled into the app back and refuses a mismatch (<code>
          version_mismatch
        </code>) before it signs.
      </p>
      <p>
        <strong>Every manifest expires: re-sign it before it does.</strong> The manifest carries
        {" "}
        <code>expiresAt</code> and <code>sequence</code>, both signed. Installed apps refuse it from
        {" "}
        <code>expiresAt</code>{" "}
        on (<code>expired</code>), so an attacker who controls the update host can&apos;t keep
        serving an old manifest to hide a newer release. Installed apps also refuse a{" "}
        <code>sequence</code> lower than the highest they accepted (<code>replayed</code>).{" "}
        <code>publish-update</code>{" "}
        sets the expiry 30 days out (<code>--expires-in &lt;days&gt;</code> or{" "}
        <code>--expires-at &lt;RFC 3339&gt;</code>) and the sequence to the Unix time in seconds (
        <code>--sequence &lt;n&gt;</code>). The sequence is never lower than the existing
        manifest&apos;s, and a new release&apos;s is higher. Before the expiry, run{" "}
        <code>denext desktop publish-update --resign</code> with the same key (and{" "}
        <code>--out</code>). It re-signs the published <code>app-update.json</code>{" "}
        with a fresh expiry and needs no artifact. Then upload the new file, for example from a
        scheduled CI job that runs more often than the expiry. A manifest that is allowed to expire
        stops every installed app from updating until you re-sign it. When the manifest already in
        {" "}
        <code>--out</code>{" "}
        (one that verifies against the key) expires within 7 days, or already has,{" "}
        <code>publish-update</code> warns and points at <code>--resign</code>.
      </p>
      <p>
        <strong>What the runtime checks before it writes anything at the install.</strong>{" "}
        The manifest&apos;s ECDSA P-256 signature against the baked key (<code>signature</code>),
        the app identifier (<code>wrong_app</code>), a version strictly newer than the running one
        (<code>downgrade</code>; the same version is simply not available), not a version that was
        rolled back (<code>rejected</code>), a manifest that has not expired (<code>expired</code>)
        and whose <code>sequence</code> is not below the one this install accepted (
        <code>replayed</code>), this platform&apos;s entry (<code>no_platform</code>), an https URL
        (<code>insecure_url</code>), a download that stops at the declared size (
        <code>size_exceeded</code>) and matches its SHA-256 (<code>integrity</code>), an archive
        without traversal, escaping links or special files (<code>unsafe_archive</code>) that holds
        this app (<code>bundle_mismatch</code>) built as the manifest&apos;s version (
        <code>version_mismatch</code>), and the operating system&apos;s code signature (<code>
          os_signature
        </code>): on macOS{" "}
        <code>codesign --verify --deep --strict</code>, the same Team ID as the running app,
        Gatekeeper (<code>spctl --assess --type execute</code>) and the same signing identifier; on
        Windows a trusted Authenticode signature with the same signer as the running executable, on
        every PE file of the update (the scaffolded <code>scripts/package-windows.ts</code>{" "}
        signs them all). Linux has no OS signature; the manifest signature and the hash are the
        whole check there.
      </p>
      <p>
        <strong>On macOS the update must be notarized.</strong>{" "}
        &quot;Same signer&quot; on macOS means the same Team ID <em>and</em>{" "}
        Gatekeeper acceptance. Any notarized identity from the same team passes; a Developer ID
        build that is not notarized is refused (<code>
          os_signature: Gatekeeper rejects the staged app
        </code>) even though its signer matches, and so is an Apple Development–signed build from
        the same team. Package the release you publish with your Developer ID identity and{" "}
        <code>DENEXT_NOTARY_PROFILE</code> set (see <a href="#notarization">Notarization</a>).{" "}
        <code>denext desktop publish-update</code> runs <code>spctl -a -vv -t exec</code> on the
        {" "}
        <code>.app</code> and warns when Gatekeeper does not accept it as notarized, and an{" "}
        <code>AppUpdateError</code> for a Gatekeeper refusal carries the same hint.
      </p>
      <p>
        <strong>Dev builds.</strong>{" "}
        An ad-hoc signed or unsigned app (a local build) cannot tell who may replace it, so it
        refuses updates unless you pass <code>allowUnsignedDev: true</code>, and{" "}
        <code>allowInsecureLoopback: true</code> accepts <code>http://</code>{" "}
        to a loopback test server. Both are for development only; a signed app ignores{" "}
        <code>allowUnsignedDev</code>.
      </p>
      <p>
        <strong>Swap, confirm, roll back.</strong>{" "}
        A helper (the app&apos;s own executable in a hidden mode) waits for the app to exit, swaps
        the install (one atomic exchange on macOS and Linux, two renames on Windows), keeps the
        previous app as <code>&lt;name&gt;.old</code>{" "}
        next to it and relaunches the new version. That first launch is a trial: once it is
        confirmed, <code>.old</code>{" "}
        is deleted, and a version that is still unconfirmed when the app is next launched (it
        crashed or never confirmed) is rolled back and refused from then on. <code>runDesktop</code>
        {" "}
        confirms the trial for you as soon as the window has loaded (the page&apos;s{" "}
        <code>load</code>{" "}
        event reached the Deno process), so a version that crashes before its window renders still
        rolls back. When your app has a better health check (its backend answered, the user is still
        signed in), set <code>desktop.update.autoConfirm: false</code> and call{" "}
        <code>confirmAppUpdate()</code> from <code>denext/desktop/updater</code>{" "}
        yourself; it is a no-op when no update is pending, so it is safe on every launch.{" "}
        <code>appUpdateStatus()</code>{" "}
        reports the running version, whether updates can run here (and why not), the update phase, a
        version on trial, the last one rolled back (<code>rejectedVersions</code>{" "}
        lists all of them), the highest manifest <code>sequence</code>{" "}
        accepted (<code>manifestSequence</code>) and where this launch came from (<code>
          null
        </code>{" "}
        outside the pinned runtime). A refusal throws an <code>AppUpdateError</code> whose{" "}
        <code>code</code> is one of those above.
      </p>
      <p>
        <strong>Where it cannot update.</strong>{" "}
        No privilege escalation: an install this user cannot write (a <code>.pkg</code>{" "}
        in a root-owned <code>/Applications</code> folder, an MSI in Program Files, a{" "}
        <code>.deb</code>) fails with <code>install_not_writable</code>{" "}
        and is updated by its installer. A macOS app running translocated (launched from Downloads
        without being moved) and a <code>deno desktop --compress</code> self-extracting app are{" "}
        <code>unsupported_layout</code>.
      </p>

      <h2 id="desktop-platform-files">Platform-specific files</h2>
      <p>
        A component can have a desktop file of its own: <code>BigButton.desktop.tsx</code>{" "}
        for every desktop OS, or <code>BigButton.macos.tsx</code> / <code>.windows.tsx</code> /{" "}
        <code>.linux.tsx</code> for one. <code>denext desktop run</code>{" "}
        exports for the OS it runs on, and <code>denext desktop package</code>{" "}
        for the package's target OS (a Windows package built on a Mac gets the <code>.windows</code>
        {" "}
        files), probing the OS, then <code>.desktop</code>, then{" "}
        <code>.web</code>, then the plain file. See{" "}
        <a href="/docs/platform-files">platform-specific files</a>.
      </p>

      <h2 id="desktop-capabilities">Native capabilities</h2>
      <p>
        A desktop app's native side is the Deno process <code>denext/desktop</code>{" "}
        runs beside the window. The same <code>denext/mobile</code>{" "}
        functions an iOS or Android app calls work in the window: when{" "}
        <code>runtimePlatform()</code> is <code>"desktop"</code>{" "}
        they ask the runtime over its token-gated bridge, loading the desktop code lazily (web and
        mobile bundles never fetch it). Each is off until you enable it:
      </p>
      <Code lang="bash">
        {`denext desktop add secure-store fs context-menu   # writes desktop.capabilities
denext desktop add --list                          # every capability, its trust level
denext desktop add dialogs --dry-run               # the config diff + permissions, no write`}
      </Code>
      <p>
        The OS the window runs on needs no capability: <code>desktopOs()</code> from{" "}
        <code>denext/desktop/client</code> returns <code>"darwin"</code>, <code>"windows"</code>,
        {" "}
        <code>"linux"</code> (Deno&apos;s <code>Deno.build.os</code>), or <code>undefined</code>
        {" "}
        off desktop. Read it instead of the injected <code>__denext</code> global, which is private.
      </p>
      <Code lang="ts">
        {`import { desktopOs } from "denext/desktop/client";

const shortcut = desktopOs() === "darwin" ? "Cmd+K" : "Ctrl+K";`}
      </Code>
      <p>
        <code>denext desktop add</code> splices the capability into{" "}
        <code>desktop.capabilities</code> in <code>denext.config.ts</code>{" "}
        (comments and the rest of the file keep their bytes; a key you already customised is kept)
        and prints the Deno permissions it adds per OS. That one object is both the runtime's
        allowlist (a call to a capability that is not listed is refused{" "}
        <code>unavailable</code>, and the function keeps its web path) and the source the package
        scripts derive the app's <code>--allow-*</code> flags from.
      </p>
      <Callout kind="note">
        <strong>Packaging permissions.</strong> The scaffolded packaging scripts derive the app's
        {" "}
        <code>--allow-*</code> from its enabled capabilities (the table below) in place of{" "}
        <code>-A</code>: a loopback <code>--allow-net</code>, broad <code>--allow-read</code> /{" "}
        <code>--allow-env</code> for the app's own bundle and support directory, and only the{" "}
        <code>--allow-run</code> / <code>--allow-ffi</code> / <code>--allow-sys</code> (plus a broad
        {" "}
        <code>--allow-write</code>{" "}
        when a capability writes) that the enabled capabilities actually need. The clipboard, global
        shortcuts, launch at login and notifications capabilities, and any{" "}
        <code>desktop.app.deepLinks</code>{" "}
        scheme (claiming it back from another app), need an unscoped <code>--allow-sys</code>{" "}
        under the pinned runtime. A list of names (<code>--allow-sys=osRelease</code>) does not
        satisfy them. <code>denext desktop package --regenerate-scripts</code> rewrites{" "}
        <code>scripts/package-*.ts</code> from the current template, keeping a <code>.bak</code>
        {" "}
        of any file it changes. <code>denext desktop package</code>{" "}
        warns when a script is stale: one from before denext 3.1 builds without the pinned runtime.
        {" "}
        <code>desktopRuntimeDenoFlags</code>{" "}
        stays exported for scripts written before 5.0 and returns no flags.
      </Callout>
      <Callout kind="note">
        <strong>The network grant by direction.</strong>{" "}
        On the pinned runtime (built by denext&apos;s toolchain) the packaging scripts and{" "}
        <code>desktop run</code> / <code>dev</code> bake <code>--allow-net-connect</code> and{" "}
        <code>--allow-net-listen</code> in place of one{" "}
        <code>--allow-net</code>: the app listens only on loopback (
        <code>127.0.0.1</code>,{" "}
        <code>localhost</code>, on the port it picks at launch) and connects to loopback plus the
        hosts it needs (a non-loopback <code>spa.proxy</code> target, the update hosts,{" "}
        <code>dev --lan</code>&apos;s dev server). A dependency can no longer open a listener of its
        own. <code>desktop.extraPermissions.net</code> (and a sidecar&apos;s{" "}
        <code>permissions.net</code>) still grants both directions; <code>netConnect</code> /{" "}
        <code>netListen</code>{" "}
        grant one. Every runtime denext 5.0 builds on has the split, so the packaging scripts and
        {" "}
        <code>desktop run</code> / <code>dev</code>{" "}
        always bake it. A hand-written packaging script derives the same flags with{" "}
        <code>desktopBuildFlags(config, os, {"{ netSplit: true }"})</code> from{" "}
        <code>denext/desktop</code>: with <code>netSplit</code> it bakes{" "}
        <code>--allow-net-connect</code> /{" "}
        <code>--allow-net-listen</code>; without it (the function&apos;s default) a single{" "}
        <code>--allow-net</code>.
      </Callout>
      <Callout kind="note">
        <strong>What is verified.</strong>{" "}
        The bridge is tested end to end against the real runtime (the wire, and a headless Chromium
        page: token, origin, preflight, frames, event replay, fallback), and every capability runs
        in a packaged window:{" "}
        <a href="https://github.com/Brainwires/denext/tree/main/examples/desktop-kitchen-sink">
          examples/desktop-kitchen-sink
        </a>{" "}
        turns each one on, calls it from the page and asserts the result, on Linux, macOS (arm64 and
        Intel) and Windows in CI (<code>.github/workflows/desktop-window.yml</code>); a check a
        hosted runner can't run reports why it skipped. On Windows the same test also signs: it
        creates two throwaway self-signed code-signing certificates, packages builds with one
        through{" "}
        <code>scripts/package-windows.ts</code>, re-signs a copy with the other, and checks the
        signer of every PE file. On an elevated runner (CI) it trusts both certificates for the run,
        and a full-app update signed by the other certificate is refused (
        <code>os_signature</code>) while the same signer's installs, is confirmed and stays.
      </Callout>
      <table class="table">
        <thead>
          <tr>
            <th>Capability</th>
            <th>Page APIs</th>
            <th>Permissions (macOS · Windows · Linux)</th>
            <th>Trust</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <code>secure-store</code>
            </td>
            <td>
              <code>secureStore</code> (Keychain · Credential Manager · libsecret)
            </td>
            <td>
              <code>--allow-run</code>: security only while <code>desktop.secureStore.legacy</code>
              {" "}
              is on ·{" "}
              none where the runtime has its own Windows store (the Credential Manager); else{" "}
              <code>--allow-run</code>: Windows PowerShell by absolute path (a script interpreter,
              so any code in the app can run scripts through it) · none. On an older runtime macOS,
              Linux and Windows (with the runtime&apos;s store) also bake an unscoped{" "}
              <code>--allow-sys</code> (the runtime&apos;s store)
            </td>
            <td>full</td>
          </tr>
          <tr>
            <td>
              <code>fs</code>
            </td>
            <td>
              <code>readFile</code>, <code>writeFile</code>, <code>deleteFile</code>,{" "}
              <code>listDir</code>, <code>downloadToFile</code>
            </td>
            <td>
              <code>--allow-write</code>{" "}
              scoped to the app-support / cache folders (denext&apos;s runtime with{" "}
              <code>desktop.app.identifier</code>; broad before, the runtime confining it)
            </td>
            <td>broad</td>
          </tr>
          <tr>
            <td>
              <code>sqlite</code>
            </td>
            <td>
              <code>openSqlite</code>, <code>deleteSqlite</code> (<code>node:sqlite</code>)
            </td>
            <td>
              <code>--allow-write</code>{" "}
              scoped to the app-support folder (denext&apos;s runtime with{" "}
              <code>desktop.app.identifier</code>; broad before, runtime-confined)
            </td>
            <td>broad</td>
          </tr>
          <tr>
            <td>
              <code>context-menu</code>
            </td>
            <td>
              <code>showContextMenu</code>, <code>useContextMenu</code>{" "}
              (the OS&apos;s own menu with submenus and a real dismissal; pinned runtime, the
              in-page menu otherwise)
            </td>
            <td>none (a runtime API)</td>
            <td>none</td>
          </tr>
          <tr>
            <td>
              <code>shell</code>
            </td>
            <td>
              <code>openExternal</code>, <code>openPath</code>, <code>revealInFileManager</code>,
              {" "}
              <code>moveToTrash</code>
            </td>
            <td>
              <code>--allow-run</code>: open, osascript · explorer, rundll32, powershell · xdg-open,
              gio, dbus-send
            </td>
            <td>full</td>
          </tr>
          <tr>
            <td>
              <code>auth-session</code>
            </td>
            <td>
              <code>openAuthSession</code>{" "}
              (system-browser OAuth, loopback or custom-scheme callback; default-deny until enabled)
            </td>
            <td>
              <code>--allow-run</code>: open · rundll32 · xdg-open
            </td>
            <td>full</td>
          </tr>
          <tr>
            <td>
              <code>dialogs</code>
            </td>
            <td>
              <code>pickDocument</code>, <code>saveFile</code>, <code>pickFolder</code>{" "}
              (the OS&apos;s own panels under the pinned runtime, filtered by <code>types</code>)
            </td>
            <td>
              unscoped <code>--allow-read</code> /{" "}
              <code>--allow-write</code>, plus osascript · PowerShell (macOS / Windows without the
              runtime&apos;s panels)
            </td>
            <td>full</td>
          </tr>
          <tr>
            <td>
              <code>notifications</code>
            </td>
            <td>
              <code>scheduleNotification</code>, <code>cancelNotification</code>,{" "}
              <code>pendingNotifications</code>, <code>setNotificationCategories</code>,{" "}
              <code>onLocalNotificationTapped</code>,{" "}
              <code>requestPermission("notifications")</code>, <code>requestPushPermission</code>
              {" "}
              (the OS&apos;s own notifications, scheduled and repeating; pinned runtime, the WebView
              Notification API otherwise)
            </td>
            <td>
              unscoped <code>--allow-sys</code> (the pinned runtime requires it)
            </td>
            <td>broad</td>
          </tr>
          <tr>
            <td>
              <code>keep-awake</code>
            </td>
            <td>
              <code>useKeepAwake</code>
            </td>
            <td>
              <code>--allow-run</code>: caffeinate · <code>--allow-ffi</code>: kernel32.dll ·{" "}
              <code>--allow-run</code>: systemd-inhibit
            </td>
            <td>full</td>
          </tr>
          <tr>
            <td>
              <code>clipboard</code>
            </td>
            <td>
              <code>readClipboard</code>, <code>writeClipboard</code>, <code>clipboardFormats</code>
              {" "}
              (text, HTML and PNG images)
            </td>
            <td>
              unscoped <code>--allow-sys</code> (the pinned runtime requires it)
            </td>
            <td>broad</td>
          </tr>
          <tr>
            <td>
              <code>device</code>
            </td>
            <td>
              <code>deviceInfo</code> (OS and release)
            </td>
            <td>
              <code>--allow-sys=osRelease</code>
            </td>
            <td>scoped</td>
          </tr>
          <tr>
            <td>
              <code>global-shortcuts</code>
            </td>
            <td>
              <code>registerShortcut</code>, <code>unregisterShortcut</code>,{" "}
              <code>listShortcuts</code> (<code>denext/desktop/app</code>; pinned runtime)
            </td>
            <td>
              unscoped <code>--allow-sys</code> (the pinned runtime requires it)
            </td>
            <td>broad</td>
          </tr>
          <tr>
            <td>
              <code>launch-at-login</code>
            </td>
            <td>
              <code>getLaunchAtLogin</code>, <code>setLaunchAtLogin</code>{" "}
              (<code>denext/desktop/app</code>; login item · <code>Run</code>{" "}
              value · XDG autostart; pinned runtime)
            </td>
            <td>
              unscoped <code>--allow-sys</code> (the pinned runtime requires it)
            </td>
            <td>broad</td>
          </tr>
          <tr>
            <td>
              <code>system-stats</code>
            </td>
            <td>
              <a href="#desktop-system-stats">
                <code>system.stats</code>, <code>system.onStats</code>
              </a>{" "}
              (<code>denext/desktop/client</code> and{" "}
              <code>denext/desktop</code>: aggregate CPU, GPU and memory load; a runtime with{" "}
              <code>Deno.desktop.systemStats</code>)
            </td>
            <td>none</td>
            <td>none</td>
          </tr>
          <tr>
            <td>
              <code>updates</code>
            </td>
            <td>
              <code>checkForUpdates</code>, <code>applyUpdates</code>{" "}
              (<code>denext/updates</code>: the <a href="#desktop-updates">UI overlay</a>, then the
              {" "}
              <a href="#desktop-app-updates">full app</a>, with download progress)
            </td>
            <td>
              broad <code>--allow-write</code>{" "}
              (the overlay in the app-support folder); the feed and manifest hosts from{" "}
              <code>desktop.update</code>
            </td>
            <td>broad</td>
          </tr>
          <tr>
            <td>
              <code>passkeys</code>
            </td>
            <td>
              native passkeys for <code>denext/desktop/clerk</code>{" "}
              (Touch ID / iCloud Keychain · Windows Hello · none on Linux; pinned runtime)
            </td>
            <td>
              none (a runtime API; pin the RP IDs with <code>{"{ rpIds }"}</code>, or{" "}
              <code>--rp-id &lt;domain&gt;</code>)
            </td>
            <td>none</td>
          </tr>
          <tr>
            <td>
              <code>local-ipc</code>
            </td>
            <td>
              <code>listenLocalIpc</code>, <code>connectLocalIpc</code>{" "}
              (<code>denext/desktop</code>: per-user POSIX sockets in{" "}
              <code>&lt;app data&gt;/ipc</code> and Windows per-user named pipes)
            </td>
            <td>
              <code>--allow-net=unix:$DENO_DESKTOP_IPC</code> (needs{" "}
              <code>desktop.app.identifier</code>; runtime expands read/write on POSIX)
            </td>
            <td>scoped</td>
          </tr>
          <tr>
            <td>
              <code>speech-recognition</code>
            </td>
            <td>
              <code>startSpeechRecognition</code>, <code>stopSpeechRecognition</code>,{" "}
              <code>speechRecognitionLocales</code>, <code>onSpeechRecognitionEvent</code>{" "}
              (<code>denext/desktop/window</code>: macOS <code>SFSpeechRecognizer</code>{" "}
              · Windows WinRT <code>SpeechRecognizer</code> · unsupported on Linux)
            </td>
            <td>
              none (a runtime API; macOS: <code>NSSpeechRecognitionUsageDescription</code>,{" "}
              <code>NSMicrophoneUsageDescription</code>, and{" "}
              <code>com.apple.security.device.audio-input</code>)
            </td>
            <td>scoped</td>
          </tr>
          <tr>
            <td>
              <code>midi</code>
            </td>
            <td>
              <code>navigator.requestMIDIAccess()</code>{" "}
              in the app&apos;s Deno backend (CoreMIDI on macOS · WinMM on Windows · ALSA sequencer
              on Linux); enable with <code>denext desktop add midi</code> (or{" "}
              <code>denext desktop add midi --sysex</code>)
            </td>
            <td>
              <code>--allow-midi</code> (or <code>--allow-midi=devices,sysex</code> with{" "}
              <code>{"{ sysex: true }"}</code> / <code>--sysex</code>)
            </td>
            <td>scoped</td>
          </tr>
          <tr>
            <td>
              <code>microphone</code>
            </td>
            <td>
              the page&apos;s own{" "}
              <code>getUserMedia({"{ audio: true }"})</code>, for the app origin only
              (<a href="#desktop-media-capture">packaged app</a> on denext&apos;s runtime)
            </td>
            <td>
              none (the webview captures; macOS: <code>NSMicrophoneUsageDescription</code> and the
              {" "}
              <code>audio-input</code> entitlement)
            </td>
            <td>none</td>
          </tr>
          <tr>
            <td>
              <code>camera</code>
            </td>
            <td>
              the page&apos;s own{" "}
              <code>getUserMedia({"{ video: true }"})</code>, for the app origin only
              (<a href="#desktop-media-capture">packaged app</a> on denext&apos;s runtime)
            </td>
            <td>
              none (macOS: <code>NSCameraUsageDescription</code> and the <code>camera</code>{" "}
              entitlement)
            </td>
            <td>none</td>
          </tr>
        </tbody>
      </table>
      <Callout kind="note">
        <strong>What the runtime refuses.</strong>{" "}
        The page is untrusted, so each capability has limits beyond its Deno flags.{" "}
        <code>downloadToFile</code> fetches only <code>http</code>/<code>https</code>{" "}
        URLs, refuses loopback and link-local targets (<code>localhost</code>,{" "}
        <code>127.0.0.0/8</code>, <code>::1</code>, <code>169.254.0.0/16</code>,{" "}
        <code>fe80::/10</code>, checked after DNS and again on every redirect, a resume included),
        stops after 100 MiB (counted over the whole file when it resumes) or 10 minutes, and leaves
        nothing behind on a cancel. A pause, a network failure or a restart keeps the bytes so far
        in <code>&lt;file&gt;.part</code>{" "}
        beside the file, with a sidecar naming the URL; it is continued only for that URL and that
        file, with an <code>If-Range</code>{" "}
        request, else started over. A file the user picked on its own (a single-file{" "}
        <code>picked</code>{" "}
        handle) grants that file only, so its partial and sidecar go in the app&apos;s cache
        directory instead (<code>denext-downloads/</code>, named by a hash of the destination):
        nothing is created or removed beside the picked file. A download started with an{" "}
        <code>id</code>{" "}
        into an app folder is also recorded across restarts, as the mobile plugin records its
        transfers: <code>fileTransfers()</code>{" "}
        lists it after one (a download the app quit during as{" "}
        <code>failed</code>, resumable from its partial file), <code>resumeFileTransfer</code>{" "}
        continues it with the request headers it was started with, and a cancel drops its record
        with its partial file; a done record is listed for 7 days unless forgotten first. The
        record&apos;s file never holds a credential header (<code>Authorization</code>,{" "}
        <code>Cookie</code>, an API key or token): those stay in memory for the launch, so after a
        restart a download started with one is refused by{" "}
        <code>resumeFileTransfer</code>; start it again with <code>downloadToFile</code>{" "}
        and its headers (the same{" "}
        <code>id</code>, URL and file) and it continues from its partial file. The file is readable
        by the user only on macOS and Linux (mode{" "}
        <code>0600</code>); Windows ignores the mode, and the file takes the user profile&apos;s
        ACL. It sends the page&apos;s request headers except those a browser&apos;s{" "}
        <code>fetch</code> refuses (<code>Cookie</code>, <code>Host</code>,{" "}
        <code>Origin</code>, the hop-by-hop and <code>Sec-</code> / <code>Proxy-</code>{" "}
        ones), and drops <code>Authorization</code>{" "}
        on a redirect to another origin. LAN addresses (<code>
          192.168.x.x
        </code>, <code>10.x.x.x</code>, …) stay allowed, so a download from a NAS works.{" "}
        <code>openPath</code> refuses programs, scripts and launchers (<code>.exe</code>,{" "}
        <code>.bat</code>, <code>.command</code>, <code>.terminal</code>,{" "}
        <code>.desktop</code>, an executable file, …), because the default app would run them.{" "}
        <code>fs</code>, <code>shell</code>{" "}
        and drag-out never reach the runtime's own folders in the data directory (the updater's{" "}
        <code>ui-updates</code>, the download records&apos; <code>denext-transfers</code>{" "}
        (a live record holds its non-credential request headers), the detached-sidecar registry{" "}
        <code>sidecars</code>, the local IPC sockets&apos;{" "}
        <code>ipc</code>, and the web engine's profile: <code>CEF</code>, <code>WebKitGTK</code>,
        {" "}
        <code>WebView2</code>, in any letter case) nor <code>sidecars</code>{" "}
        in the cache directory (the packages a bundled sidecar loads): no read, list, write, delete,
        open, reveal, trash or drag. SQLite connections cannot <code>ATTACH</code>{" "}
        another file, and a <code>query</code>{" "}
        stops after 20 seconds of producing rows (a single long statement still blocks the app,
        since <code>node:sqlite</code>{" "}
        cannot be interrupted). A reload releases the previous page's keep-awake holds.
      </Callout>
      <Callout kind="note">
        <strong>Native vs the WebView on Deno Desktop.</strong>{" "}
        Most capabilities run in the Deno process: <code>fs</code>, <code>sqlite</code> and{" "}
        <code>secure-store</code> keep data that survives a relaunch (<code>secure-store</code>{" "}
        uses the runtime&apos;s own Keychain store on macOS, the runtime&apos;s libsecret on Linux
        and, on Windows, the runtime&apos;s own Credential Manager store (DPAPI-encrypted, written
        by the app&apos;s own process, values up to 64 KiB, no PowerShell and no{" "}
        <code>--allow-run</code>), else WinRT <code>PasswordVault</code> via{" "}
        <code>powershell.exe</code>{" "}
        — that backend is verified by the Windows CI round-trip). An item an older denext wrote to
        the <code>PasswordVault</code>{" "}
        moves to the Credential Manager when the app looks it up during its first run of the updated
        build (with <code>desktop.app.identifier</code>{" "}
        set, and an app data folder from an earlier run); a key the app first reads only after that
        run stays in the{" "}
        <code>PasswordVault</code>, which the app no longer reads (nothing there without
        PowerShell); <code>shell</code>, <code>dialogs</code> and <code>keep-awake</code>{" "}
        drive OS programs. Under denext&apos;s pinned runtime, <code>dialogs</code>{" "}
        shows the OS&apos;s own panels (<code>NSOpenPanel</code> as a sheet on the window,{" "}
        <code>IFileOpenDialog</code>; on Linux the desktop&apos;s own dialog through
        xdg-desktop-portal&apos;s FileChooser wherever the portal offers one, else GTK&apos;s
        chooser, as <code>platformFeatures().fileChooser</code> reports) with the page&apos;s MIME
        {" "}
        <code>types</code> as file-type filters, and <code>clipboard</code>{" "}
        reads and writes the OS clipboard — text, HTML (<code>
          {`readClipboard({ format: "html" })`}
        </code>, <code>{`writeClipboard({ html, text })`}</code>) and PNG images (base64,{" "}
        <code>{`{ format: "image" }`}</code> / <code>{`{ image }`}</code>), with{" "}
        <code>clipboardFormats()</code> listing what it holds. <code>notifications</code>{" "}
        use the OS&apos;s own notification center and <code>context-menu</code>{" "}
        uses the OS&apos;s native menu (see{" "}
        <a href="#desktop-notifications">Notifications and menus</a>); when a capability is not
        enabled, the page falls back to the WebView Notification API and in-page menu.
      </Callout>
      <Callout kind="note">
        <strong>The secure store on Linux.</strong> <code>secure-store</code>{" "}
        is the pinned runtime&apos;s own: the Secret Service through libsecret, which every desktop
        ships. Under denext&apos;s runtime each item is also keyed by the app id (<code>
          laufey-app-id
        </code>, from{" "}
        <code>desktop.app.identifier</code>), so two apps using the same service and account no
        longer share it; an item an older build wrote under the shared attributes moves into the
        app&apos;s namespace when the app first looks it up during its first run of the updated
        build, and only when that app had run here before (a newly installed app never takes another
        app&apos;s item). An app without an identifier has no namespace: it neither moves nor sees
        the shared items. (The <code>.deb</code> / <code>.rpm</code> depend on{" "}
        <code>libsecret-1-0</code> /{" "}
        <code>libsecret</code>). It needs a Secret Service provider: GNOME Keyring, or KWallet with
        its Secret Service enabled. When there is none, or its keyring is locked, every call rejects
        with <code>backend_unavailable</code>{" "}
        and a reason naming the fix: &quot;install gnome-keyring&quot;, &quot;enable KWallet&apos;s
        Secret Service&quot; (KWallet runs but doesn&apos;t serve it), no D-Bus session bus, or a
        locked keyring — refused at once where no one can answer the unlock prompt, else after the
        prompt goes unanswered for 20 seconds. It never reads as a missing value: <code>get</code>
        {" "}
        returns <code>null</code>{" "}
        only for a key that is really not there, and there is never a plaintext fallback. Items
        carry the <code>service</code> / <code>account</code> attributes <code>secret-tool</code>
        {" "}
        wrote, so values an older denext stored stay readable. An app that would rather keep working
        than refuse opts in per call:{" "}
        <code>{'secureStore.set(key, value, { fallback: "session" })'}</code> and{" "}
        <code>{'secureStore.get(key, { fallback: "session" })'}</code> use the page&apos;s{" "}
        <code>sessionStorage</code> when the keychain refuses (one warning, and <code>set</code>
        {" "}
        resolves{" "}
        <code>{'{ stored: "session" }'}</code>). That copy is not secret and lasts until the window
        closes; <code>get</code>{" "}
        also reads it when the keychain answers with no value for the key (a value the keychain
        holds wins), a later keychain write of the key clears it and <code>delete</code>{" "}
        clears both. Only a refusal (<code>backend_unavailable</code>, <code>store_failed</code>, or
        {" "}
        <code>unavailable</code> when the capability is not enabled) falls back: a{" "}
        <code>validation</code>, <code>forbidden</code> or <code>timeout</code> error still rejects.
      </Callout>
      <Callout kind="note">
        <strong>The secure store on macOS.</strong> Under the pinned runtime{" "}
        <code>secure-store</code>{" "}
        is the runtime&apos;s own: the app&apos;s process writes the Keychain item itself, so only
        the app may read it. Signed with a provisioning profile that grants a keychain access group
        (see{" "}
        <a href="#desktop-macos-profile">restricted entitlements</a>), the item goes to the
        data-protection keychain, which no other app can read at all. Otherwise (a Developer ID
        signature without a profile, ad-hoc, unsigned) it goes to the login keychain with an access
        list naming only the app: any other program of the user, <code>security</code>{" "}
        included, gets macOS&apos;s prompt rather than the secret, and updates signed by the same
        identity keep access. An ad-hoc or unsigned build is a new program to macOS each time it is
        rebuilt, so its first read after a rebuild shows the prompt (Always Allow). The login
        keychain guards reads, not writes: another program of the user can replace an item&apos;s
        value or plant one without a prompt. An app signed by a team (Developer ID, development, App
        Store) reads such an item as not there (<code>null</code>), as macOS stamps the writer on
        it; an ad-hoc build gets the prompt for it, and an unsigned build reads it as its own, so
        ship a signed build. Values an older denext stored through <code>/usr/bin/security</code>
        {" "}
        (readable by any program of the user) move over on their first read during the first launch
        under the runtime&apos;s store, so a signed-in user stays signed in; that launch leaves a
        marker in the store, and later launches never import such an item again (another program
        could have planted it). A write over one the runtime&apos;s store finds in its way reads its
        value first: one it can&apos;t read fails the write and stays where it is. An older runtime
        (or the stock one) keeps the <code>security</code>{" "}
        path. Under the pinned runtime (which reads the capability list denext writes into{" "}
        <code>.deno-desktop/app.json</code>) the capability bakes no{" "}
        <code>--allow-sys</code>; an older runtime needs an unscoped one for its store. It bakes
        {" "}
        <code>--allow-run=security</code> only while <code>desktop.secureStore.legacy</code>{" "}
        is on. That is the default, so an app that shipped the <code>security</code>{" "}
        path keeps moving its users&apos; items; set{" "}
        <code>{"desktop: { secureStore: { legacy: false } }"}</code>{" "}
        (<code>DesktopSecureStoreConfig</code>, from{" "}
        <code>denext/server</code>) once it no longer needs to, and <code>security</code>{" "}
        is neither run nor baked (under a runtime without its own macOS store every call then
        rejects <code>backend_unavailable</code>, naming the setting).{" "}
        <code>denext desktop add secure-store</code> writes <code>legacy: false</code>{" "}
        when it enables the capability for the first time: such an app never shipped that path.
      </Callout>
      <Callout kind="note">
        <strong>The secure store per caller.</strong>{" "}
        The runtime can&apos;t tell the app&apos;s pages from its extensions (all of it runs in the
        app&apos;s own process), so denext keeps them apart in the service name, on every OS: the
        pages&apos; <code>secureStore</code> stores under{" "}
        <code>&lt;desktop.app.identifier&gt;/page</code>, and a <code>defineDesktopExtension</code>
        {" "}
        capability under <code>&lt;desktop.app.identifier&gt;/ext/&lt;name&gt;</code>{" "}
        (its capability name) through <code>ctx.secureStore</code> in a handler or{" "}
        <code>host.secureStore</code> in <code>setup</code> (a <code>DesktopSecureStore</code>:{" "}
        <code>get(key)</code>, <code>set(key, value)</code>,{" "}
        <code>delete(key)</code>; the page API&apos;s key rules). No page can read an
        extension&apos;s secrets, nor one extension another&apos;s. The extension store needs{" "}
        <code>secure-store</code> enabled; without it every call rejects{" "}
        <code>not_enabled</code>. Items an earlier denext stored for the pages under the bare
        identifier move into the page namespace on their first read during the first launch with
        namespaces (copied, then deleted, so a failure leaves them in place); a marker keeps later
        launches from reading the bare identifier again, and a page <code>delete</code>{" "}
        removes any copy left there.
      </Callout>
      <p>
        The new desktop-only functions reject with code <code>unavailable</code> elsewhere:{" "}
        <code>openPath</code>, <code>revealInFileManager</code> and <code>moveToTrash</code>;{" "}
        <code>saveFile</code> downloads in a browser and <code>pickFolder</code> uses{" "}
        <code>showDirectoryPicker</code>{" "}
        where the browser has it. Denext&apos;s Deno Desktop runtime keeps{" "}
        <a href="#desktop-app-origin">one stable origin</a>{" "}
        across launches so browser storage persists automatically. Enable <code>secure-store</code>,
        {" "}
        <code>fs</code> and <code>sqlite</code>{" "}
        for anything that must survive a relaunch; without them the functions fall back to browser
        storage and warn once.
      </p>
      <p>
        A page&apos;s own downloads work in the window too, with no capability: an{" "}
        <code>{"<a download>"}</code>, a <code>Content-Disposition: attachment</code>{" "}
        response or a blob export opens the OS save dialog on every backend under denext&apos;s
        pinned runtime, only for the app&apos;s own origins, with a sanitized file name and at most
        three save dialogs per window in 10 s. That includes a custom-scheme app origin (<code>
          desktop.app.origin
        </code>) on every backend: WebKit (WKWebView on macOS, WebKitGTK on Linux) downloads its
        {" "}
        <code>Content-Disposition: attachment</code> responses, and CEF and WebView2 its{" "}
        <code>{"<a download>"}</code> links; use <code>saveFile</code> (or{" "}
        <code>downloadToFile</code>{" "}
        into the app&apos;s folders) for a save flow that works identically across desktop and web
        (see <a href="/docs/desktop-runtime#page-downloads">the runtime</a>).
      </p>

      <h3 id="desktop-pty">Terminals (pty)</h3>
      <p>
        <code>denext desktop add pty</code>{" "}
        gives the page terminals: a shell started on a pseudo-terminal in the app&apos;s Deno
        process, its output streamed to the window, for a terminal emulator such as xterm.js. It is
        built on the runtime&apos;s{" "}
        <code>Deno.openPty</code>, so it needs a Deno Desktop runtime that has it (denext&apos;s
        does); under one without it every call rejects <code>unsupported</code> with the reason, and
        {" "}
        <code>denext desktop doctor</code> names the runtime it needs. The functions come from{" "}
        <code>denext/desktop/client</code>:
      </p>
      <Code lang="ts">
        {`import {
  attachPty, killPty, listPtys, onPtyData, onPtyExit, resizePty, spawnPty, writePty,
} from "denext/desktop/client";

// Subscribe first: a shell's first output can arrive before spawnPty resolves.
onPtyData(({ id, data }) => terminals.get(id)?.write(data)); // { id, seq, data }
onPtyExit(({ id, exitCode, signal }) => ended(id, exitCode, signal));

const { id, pid, shell, cwd } = await spawnPty({ cols: xterm.cols, rows: xterm.rows });
xterm.onData((data) => writePty(id, data));
xterm.onBinary((data) => writePty(id, data, { binary: true })); // one byte per character
xterm.onResize(({ cols, rows }) => resizePty(id, cols, rows));
await killPty(id); // SIGHUP; or "SIGINT" | "SIGQUIT" | "SIGTERM" | "SIGKILL"`}
      </Code>
      <p>
        <code>spawnPty</code> takes <code>cols</code> and <code>rows</code>, and optionally{" "}
        <code>shell</code>, <code>args</code> (default <code>["-l"]</code>{" "}
        on macOS and Linux, a login shell), <code>cwd</code>{" "}
        (an absolute path to an existing directory; default the home folder) and <code>env</code>
        {" "}
        (set over the app&apos;s environment). Output arrives coalesced, one <code>data</code>{" "}
        event per about 8 ms or 64 KiB, decoded as UTF-8. Each event carries a <code>seq</code>{" "}
        that grows by one per terminal; the event stream is at-least-once, and{" "}
        <code>onPtyData</code> drops a <code>seq</code> it has seen. <code>ptyInfo(id)</code>{" "}
        gives the program&apos;s process id, the terminal device (<code>tty</code>) and what runs in
        the terminal&apos;s foreground right now, asked of the OS at each call: the process&apos;s
        name (<code>process</code>), arguments (<code>argv</code>), folder (
        <code>cwd</code>), id (<code>foregroundPid</code>) and process group (
        <code>foregroundGroup</code>). That is the command a shell is waiting for, or the shell
        itself at its prompt, so a tab can show <code>vim notes.md</code>{" "}
        and the folder without a shell integration script. The runtime answers on macOS, Linux and
        Windows where its <code>Deno.Pty</code> has <code>foreground()</code>{" "}
        (elsewhere only Linux fills <code>process</code> and{" "}
        <code>cwd</code>). A field the OS refuses is left out: a <code>sudo</code>{" "}
        running as another user hides its arguments and folder. Windows has no foreground process
        group and a ConPTY is not a named device, so there <code>foregroundGroup</code> and{" "}
        <code>tty</code>{" "}
        are never set, and the foreground process is found in the process tree: the child a shell
        started last, followed through nested shells (a program started with <code>start /b</code>
        {" "}
        can be named in place of an older one).
      </p>
      <p>
        Each terminal belongs to the window that started it: its events go to that window only, and
        another window that sends its id (to write, resize, kill, inspect or attach it) gets{" "}
        <code>not_found</code>, as for an id that does not exist. Ids are random. Closing the
        window, or reloading its page, kills its terminals (<code>SIGHUP</code>, then{" "}
        <code>SIGKILL</code> if the program ignores it — on Windows ConPTY, <code>SIGHUP</code>{" "}
        closes the pseudo-console via <code>ClosePseudoConsole</code>{" "}
        with a grace period before terminating, while <code>SIGINT</code> delivers{" "}
        <code>Ctrl+C</code>), and the app&apos;s quit kills them all. With{" "}
        <code>onWindowClose: "detach"</code> they keep running instead: <code>listPtys()</code>{" "}
        lists the window&apos;s own and the detached ones, and <code>attachPty(id)</code>{" "}
        takes one over and returns what it missed (<code>replayBytes</code>{" "}
        of output per terminal, and its exit if it ended meanwhile). That helps only while the app
        outlives the window (<code>desktop.app.keepAlive</code>, or a tray), so the doctor warns
        otherwise.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
desktop: {
  capabilities: {
    pty: {
      onWindowClose: "detach", // default "kill"
      replayBytes: 1024 * 1024, // default 512 KiB; 0 keeps none
      shells: ["/bin/zsh", "/opt/homebrew/bin/fish", "C:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh.exe"],
    },
  },
},`}
      </Code>
      <Callout kind="note">
        <strong>What a page can start.</strong> Only a program on <code>shells</code>{" "}
        (absolute paths; an entry for another OS is ignored), by default the OS&apos;s login shells
        and <code>/bin/sh</code> on macOS and Linux, Windows PowerShell and <code>cmd.exe</code>
        {" "}
        on Windows. With no <code>shell</code>, a terminal starts the user&apos;s{" "}
        <code>$SHELL</code> when it is on the list, else the first entry. The package scripts bake
        {" "}
        <code>--allow-run</code>{" "}
        for exactly those paths, never an unscoped run, so the runtime refuses any other program
        too; <code>denext desktop doctor</code> prints the list. The page&apos;s <code>env</code>
        {" "}
        never carries a variable whose name starts with <code>LD_</code> or <code>DYLD_</code>{" "}
        (the runtime refuses them under a scoped{" "}
        <code>--allow-run</code>), and a parent terminal&apos;s (<code>TMUX</code>, …) is not
        inherited. A shell is still full trust: what is typed into it runs as the user, so enable
        {" "}
        <code>pty</code>{" "}
        only in an app whose page you trust with that. On Windows (10 1809 and later) the terminal
        is a ConPTY, whose output carries its own VT sequences even for plain text; under a runtime
        without terminals on Windows, opening one rejects with <code>unsupported</code>{" "}
        (<code>error.data.reason</code> says why).
      </Callout>

      <h3 id="desktop-system-stats">System stats</h3>
      <p>
        <code>denext desktop add system-stats</code>{" "}
        lets the app show how busy the machine is: the CPU, GPU and memory load, in percent, from
        {" "}
        <code>system.stats()</code> and <code>system.onStats()</code>. The page imports{" "}
        <code>system</code> from{" "}
        <code>denext/desktop/client</code>; code in the app&apos;s own process (an extension,{" "}
        <code>desktop.ts</code>) imports the same shape from{" "}
        <code>denext/desktop</code>, which reads the runtime directly. It is built on the
        runtime&apos;s{" "}
        <code>Deno.desktop.systemStats</code>, so it needs a Deno Desktop runtime that has it
        (denext&apos;s does); under one without it every call is <code>unsupported</code>.
      </p>
      <Code lang="ts">
        {`import { system, type SystemStats } from "denext/desktop/client";

const now: SystemStats = await system.stats(); // { perCore: true } adds cpu.cores
// {
//   at: 1767225600000,                       // ms since the epoch
//   cpu: { total: 23.5, cores?: [41, 6, …] },
//   gpu: { utilization: 12, devices?: [{ name: "Apple M3", utilization: 12 }] },
//   memory: { pressure: 38, usedBytes?: 12884901888, totalBytes?: 34359738368 },
// }

const stop = system.onStats((s) => render(s), {
  intervalMs: 2000, // at least 1000, else a RangeError
  onError: (err) => showUnavailable(err), // unavailable, unsupported, forbidden
});
stop(); // ends the subscription and its sampler`}
      </Code>
      <p>
        Every figure is a percentage from 0 to 100, and one the OS does not report is{" "}
        <code>null</code>{" "}
        (an optional field is left out). The CPU figure is the share of time the cores were busy
        since this caller&apos;s previous sample: each window has its own sampler for{" "}
        <code>stats()</code>{" "}
        (the first call primes it, about 100 ms) and each subscription one of its own, so two
        callers never take each other&apos;s deltas. The runtime samples only while a subscription
        runs, and skips its ticks while every app window is hidden. Samples go to the subscribing
        window only, and a window&apos;s subscriptions end when it closes or its page reloads.
      </p>
      <p>
        The figures are aggregate only: no process list, no names beyond the GPU&apos;s. So the
        capability bakes no Deno permission; the runtime serves it to an app whose packaged launch
        config lists <code>systemStats</code>, and answers <code>forbidden</code>{" "}
        (the runtime&apos;s <code>NotCapable</code>) otherwise. Where the numbers come from:
      </p>
      <ul>
        <li>
          macOS: <code>host_processor_info</code> (CPU), IOKit&apos;s <code>IOAccelerator</code>
          {" "}
          <code>PerformanceStatistics</code> (GPU) and the <code>memorystatus</code>{" "}
          level (memory pressure).
        </li>
        <li>
          Linux: <code>/proc/stat</code> (CPU), <code>/proc/meminfo</code> (memory), amdgpu&apos;s
          {" "}
          <code>gpu_busy_percent</code> and NVML where the NVIDIA driver provides it (GPU;{" "}
          <code>null</code> otherwise).
        </li>
        <li>
          Windows: <code>GetSystemTimes</code> (CPU), the PDH <code>GPU Engine</code>{" "}
          counters (GPU) and <code>GlobalMemoryStatusEx</code> (memory).
        </li>
      </ul>

      <h3 id="picked-files-and-folders">Picked files and folders</h3>
      <p>
        A page never reaches a file outside the app&apos;s own folders by path. The dialogs{" "}
        <code>pickDocument</code>, <code>saveFile</code> and <code>pickFolder</code> resolve{" "}
        <code>{"{ path, handle }"}</code> (or <code>null</code> when cancelled): the{" "}
        <code>handle</code>{" "}
        is an opaque string the runtime issued for exactly the item the user chose, and the{" "}
        <code>path</code> is for display only; it is never accepted back as authority. Pass{" "}
        <code>{"{ picked: handle }"}</code> as the <code>directory</code> of <code>readFile</code> /
        {" "}
        <code>writeFile</code> / <code>deleteFile</code> / <code>listDir</code> /{" "}
        <code>downloadToFile</code> (paths relative to a picked folder, <code>""</code>{" "}
        for a picked file), and the result or <code>{"{ handle }"}</code> to <code>openPath</code> /
        {" "}
        <code>revealInFileManager</code> / <code>moveToTrash</code>.
      </p>
      <Code lang="ts">
        {`import { listDir, openPath, pickFolder, writeFile } from "denext/mobile";

const folder = await pickFolder(); // { name, path (display only), handle } | null
if (folder) {
  const directory = { picked: folder.handle };
  await writeFile("export/report.csv", csv, { directory, recursive: true });
  const names = (await listDir("export", { directory })).map((e) => e.name);
  await openPath(folder); // the handle travels, not the path
}`}
      </Code>
      <ul>
        <li>
          An open-panel handle (<code>pickDocument</code>) is read-only; a <code>saveFile</code>
          {" "}
          handle reads and writes that one file; a <code>pickFolder</code>{" "}
          handle reads and writes inside the folder (a <code>..</code>{" "}
          or a symlink out of it is refused). Trashing needs a writable handle.
        </li>
        <li>
          <code>listDir</code> on a picked folder returns entry names, never absolute paths.
        </li>
        <li>
          Handles last for the launch. An unknown, forged or expired handle, or a write through a
          read-only one, rejects with code <code>forbidden</code>; narrow it with{" "}
          <code>isDesktopBridgeError</code> from <code>denext/desktop/client</code>. Without the
          {" "}
          <code>fs</code> capability a picked handle rejects <code>unavailable</code>{" "}
          rather than falling back to browser storage.
        </li>
        <li>
          In a browser with the File System Access API (Chromium), the same calls use{" "}
          <code>showDirectoryPicker</code> / <code>showOpenFilePicker</code> /{" "}
          <code>showSaveFilePicker</code>{" "}
          and the handle lasts until the page unloads (the browser asks once before the first
          write). Elsewhere the old fallbacks run: a file input, a download, and{" "}
          <code>unavailable</code> for <code>pickFolder</code>. Inside the iOS/Android shell{" "}
          <code>{"{ picked }"}</code> rejects <code>unavailable</code>.
        </li>
      </ul>

      <h2 id="desktop-window">The window</h2>
      <p>
        <code>denext/desktop/window</code>{" "}
        is the page&apos;s control over its own window: maximize, minimize, fullscreen and their
        events, size and size limits, the displays, the title bar, a backdrop, a cancelable close,
        quitting, files dragged in and out, and <a href="#desktop-web-views">embedded web views</a>
        {" "}
        of other sites. It needs no <code>denext desktop add</code>{" "}
        (the runtime registers it for every app). The basics (size, position, title, show / hide)
        work on every runtime; the rest needs denext&apos;s pinned runtime and otherwise rejects
        {" "}
        <code>unsupported</code> — ask <code>windowCapabilities()</code>{" "}
        what this OS and backend can do. Off desktop every call rejects <code>unavailable</code>.
      </p>
      <Code lang="ts">
        {`import {
  getWindowState,
  makeWindowDraggable,
  hideWindow,
  onCloseRequested,
  onWindowStateChange,
  setWindowBackdrop,
  setWindowBounds,
} from "denext/desktop/window";

// Reopen where the user left it.
const saved = JSON.parse(localStorage.getItem("bounds") ?? "null");
if (saved) await setWindowBounds(saved);
onWindowStateChange(async () => {
  const { normalBounds } = await getWindowState();
  if (normalBounds) localStorage.setItem("bounds", JSON.stringify(normalBounds));
});

// A hidden title bar needs a drag region; vibrancy shows where the page is transparent.
makeWindowDraggable(document.querySelector("header")!);
await setWindowBackdrop("vibrancy", { material: "sidebar" });

// Ask before closing (the close button, Cmd+W / Alt+F4, or the app quitting).
onCloseRequested(() => !hasUnsavedChanges() || confirm("Discard your changes?"));

// Close to the tray, but let the app quit (Electron's before-quit + close).
onCloseRequested(({ reason }) => {
  if (reason === "quit") return true;
  void hideWindow();
  return false;
});`}
      </Code>
      <ul>
        <li>
          <strong>State</strong>: <code>maximizeWindow</code>, <code>unmaximizeWindow</code>,{" "}
          <code>minimizeWindow</code>, <code>restoreWindow</code>, <code>setFullScreen</code>,{" "}
          <code>getWindowState</code> (with <code>normalBounds</code>, what to persist) and{" "}
          <code>onWindowStateChange</code>.
        </li>
        <li>
          <strong>Size and place</strong>: <code>setWindowSize</code>,{" "}
          <code>setWindowPosition</code>, <code>setWindowBounds</code>,{" "}
          <code>setMinimumWindowSize</code> / <code>setMaximumWindowSize</code> (<code>0</code>{" "}
          = no limit), <code>getScreens</code> and{" "}
          <code>onDisplayChanged</code>. Sizes are CSS pixels; screen positions are points on macOS
          and Linux and physical pixels on Windows&apos; WebView2 backend. Wayland cannot move a
          window.
        </li>
        <li>
          <strong>Chrome</strong>: <code>setTitleBarStyle</code> (<code>"hidden"</code> /{" "}
          <code>"hiddenInset"</code>, macOS), <code>setWindowButtonPosition</code>{" "}
          (the traffic lights; <code>desktop.window.windowButtonPosition</code>{" "}
          sets them at launch), <code>setTitleVisibility</code> and <code>setToolbarStyle</code>
          {" "}
          (<a href="#desktop-title-options">native title options</a>),{" "}
          <code>setWindowBackdrop</code> (<code>"mica"</code>, <code>"acrylic"</code>,{" "}
          <code>"tabbed"</code> on Windows 11; <code>"vibrancy"</code>{" "}
          on macOS; none on the CEF backend), each resolving whether it applied. Vibrancy (and
          Windows 11 Acrylic where supported) also takes <code>state</code> (<code>"active"</code>
          {" "}
          keeps a window that is not key — an overlay, a <code>focusable: false</code>{" "}
          panel, or an inactive Acrylic window — frosted; <code>"inactive"</code> never blurs;{" "}
          <code>"followsWindow"</code>, the OS default, blurs while the window is key) and{" "}
          <code>cornerRadius</code>{" "}
          (CSS pixels, 0 to 10000, rounding the backdrop and the page). They are honoured where{" "}
          <code>windowCapabilities()</code> reports <code>vibrancyState</code> /{" "}
          <code>vibrancyCornerRadius</code>; elsewhere the backdrop is applied without them. Each
          call replaces the window&apos;s whole backdrop setup. Also <code>setWindowTitle</code>,
          {" "}
          <code>setWindowResizable</code>, <code>setAlwaysOnTop</code>, <code>showWindow</code> /
          {" "}
          <code>showWindowInactive</code> (shows without activating or stealing focus;{" "}
          <code>windowCapabilities().showInactive</code>) / <code>hideWindow</code> /{" "}
          <code>focusWindow</code>, and <code>downloadURL(url)</code>{" "}
          (starts a native download directly from the window;{" "}
          <code>windowCapabilities().downloadURL</code>). <code>makeWindowDraggable(element)</code>
          {" "}
          turns a toolbar into a drag region: CSS <code>app-region: drag</code>{" "}
          (native on CEF) and, on the system WebView backends, the window follows the pointer and a
          double click does what a double click on a title bar does for this user (maximize /
          restore, minimize, or nothing). Buttons, links and inputs inside it keep working.
        </li>
        <li>
          <strong>Title bar preferences</strong>: <code>getTitleBarPreferences()</code> and{" "}
          <code>onTitleBarPreferencesChange</code>{" "}
          report how the user set up title bars, for a page that hides the title bar and draws its
          own: the window buttons on each side and their order (<code>side</code>: macOS{" "}
          <code>"left"</code>, Windows{" "}
          <code>"right"</code>, Linux the desktop&apos;s own layout — Plasma&apos;s button order,
          GNOME&apos;s{" "}
          <code>button-layout</code>, read from xdg-desktop-portal before GSettings), the
          double-click action, the colour scheme and accent colour. Windows with the OS&apos;s frame
          already follow these settings (the compositor&apos;s own frame on KWin, Sway and X11;
          GTK&apos;s header bar on GNOME). An older runtime answers the OS&apos;s usual layout with
          {" "}
          <code>source: "unknown"</code>.
        </li>
        <li>
          <strong>Closing</strong>: while an <code>onCloseRequested</code>{" "}
          handler is registered, the runtime holds every close and asks the page; the window closes
          unless a handler returns <code>false</code>. The handler gets an event whose{" "}
          <code>reason</code> says why: <code>"close"</code> (the close button, Cmd+W / Alt+F4) or
          {" "}
          <code>"quit"</code> (the app is quitting: <code>quitApp()</code>,{" "}
          <code>Deno.desktop.quit()</code>, the Quit item of a Windows tray menu), so a
          close-to-tray window hides on a close and lets a quit through, as an Electron app checks
          an <code>isQuitting</code> flag set in <code>before-quit</code>. A handler written as{" "}
          <code>() =&gt; boolean</code>{" "}
          keeps working. Once every guarded window lets a quit go, the app quits. A page that never
          answers loses its hold: a close requested again 5 seconds later goes through.{" "}
          <code>closeWindow()</code> closes without asking; <code>quitApp()</code>{" "}
          asks first (Electron&apos;s{" "}
          <code>app.quit()</code>). Under denext&apos;s runtime the OS&apos;s own quits ask too,
          with{" "}
          <code>reason: "quit"</code>: Cmd+Q, the Dock&apos;s Quit and a logout on macOS, the
          session ending on Windows. A handler that refuses a session end asks the OS to stop it,
          which the OS may not honour: on macOS 26 a logout stopped for an app with a Dock icon,
          with an alert that offers to try again, and went on anyway for an accessory app (a real
          Windows logoff is untested). The OS is never held for long: an unanswered quit goes ahead
          after 5 seconds, a session end after 10 (macOS) or 4 (Windows). While a session end is
          pending macOS takes no input for the app, so a prompt can&apos;t be answered: decide
          without asking the user. On an older runtime Cmd+Q ends the app at once. A reload drops
          the hold.
        </li>
        <li>
          <strong>Before quitting</strong>: <code>onBeforeQuit(handler)</code> is Electron&apos;s
          {" "}
          <code>before-quit</code>: it is asked when the app quits (never on a plain close) and
          before the window&apos;s <code>onCloseRequested</code> handlers; a handler that returns
          {" "}
          <code>false</code>{" "}
          keeps the app running, and no close handler is asked then. Use it to save state on the way
          out. The OS&apos;s own quits reach it under the same runtime and limits as above.
        </li>
      </ul>
      <p>
        The same settings for the first window go in{" "}
        <code>denext.config.ts</code>; the runtime applies them when it adopts the window:
      </p>
      <Code lang="ts">
        {`export default {
  desktop: {
    window: { width: 1200, height: 800, title: "Notes", resizable: true },
    titleBar: "hiddenInset", // macOS: the page under the title bar, the traffic lights inset
    backdrop: "vibrancy", // or "mica" / "acrylic" (Windows 11), "none"
    vibrancy: { state: "active", cornerRadius: 12 }, // backdrop: "vibrancy" only
    minSize: { width: 640, height: 480 },
    maxSize: { width: 2560, height: 1600 },
  },
};`}
      </Code>
      <h3 id="desktop-window-launch">How the app starts and ends</h3>
      <p>
        <code>desktop.window.show: false</code>{" "}
        starts the app with no visible window and no flash: written to{" "}
        <code>.deno-desktop/app.json</code>{" "}
        (<code>initialWindow.showOnFirstLoad</code>), so the runtime never reveals the window it
        starts with; its page still loads, and <code>showWindow()</code> reveals it.{" "}
        <code>frameless</code>, <code>transparent</code> and <code>focusable: false</code>{" "}
        are creation-time settings and go the same way. The app quits when its last window closes;
        {" "}
        <code>desktop.app.keepAlive: true</code>{" "}
        keeps it running with none (on by default when it has a{" "}
        <a href="#desktop-backend-tray">backend tray</a>), and a page&apos;s{" "}
        <code>window.close()</code>{" "}
        then closes its own window instead of quitting. On macOS a click on the Dock icon with no
        window showing reopens the most recently closed{" "}
        <a href="#desktop-window-keys">keyed window</a>, else shows the main window again (
        <code>onDockReopen</code> in <code>denext/desktop/app</code> hears it).{" "}
        <code>runDesktop({"{ onDockReopen: (ctx) => options }"})</code> decides instead: it gets
        {" "}
        <code>ctx.closed</code> (the keyed windows the user closed, most recent first, each{" "}
        <code>{"{ key, url, title? }"}</code>) and answers the window to open, or{" "}
        <code>undefined</code> for nothing. With a window showing the click only activates the app.
        {" "}
        <code>app.windows.closed()</code> reads the same list at any time (for a{" "}
        <a href="#desktop-dock-menu">Dock menu</a> of them, say). <code>app.onDockReopen(fn)</code>
        {" "}
        on what <code>runDesktop()</code> resolves with hears every click, with{" "}
        <code>hasVisibleWindows</code>, and returns the unsubscribe. A{" "}
        <a href="#desktop-second-instance">second launch</a>{" "}
        with no window showing reopens the same way.
      </p>
      <Code lang="ts">
        {`// desktop.ts — bring back the last workspace, or open a fresh one
const app = await runDesktop({
  onDockReopen: ({ closed }) => closed[0] ?? { url: "/", key: "workspace-1" },
});
app.onDockReopen(({ hasVisibleWindows }) => console.log("Dock click", hasVisibleWindows));`}
      </Code>
      <h3 id="desktop-headless">Headless runs: a self-test with no window</h3>
      <p>
        <code>denext desktop run --headless</code>, or <code>DENEXT_DESKTOP_HEADLESS=1</code>{" "}
        in a packaged app&apos;s environment, starts the app with every window hidden while its
        pages, extensions and sidecars load and run as usual: for a self-test (a terminal&apos;s
        round trip, a sidecar&apos;s health) on a machine where no window may appear. Each page
        still runs in a real window, which is never shown: <code>runDesktop</code>{" "}
        hides the main window as soon as it adopts it, before its first page load, so the runtime
        never reveals it, every window opened later (<code>windows.open</code>,{" "}
        <code>openWindow</code>, a tray panel) is created hidden, and <code>show()</code>,{" "}
        <code>focus()</code>, <code>maximize()</code>, <code>restore()</code> and{" "}
        <code>setFullScreen()</code> on any of them, the Dock&apos;s reopen and its{" "}
        <code>bounce()</code> do nothing. The app switches to the <code>"accessory"</code>{" "}
        policy (no Dock icon) and refuses any other. The webview host reads two variables of its own
        at process start, before any page runs: <code>LAUFEY_HEADLESS=1</code>{" "}
        keeps every window hidden from the first (CEF&apos;s included) and leaves the app in the
        background at launch on macOS, and <code>LAUFEY_ACTIVATION_POLICY=accessory</code>{" "}
        means no Dock icon from the first frame. <code>denext desktop run</code> and{" "}
        <code>dev</code> set both whenever the run is headless (<code>--headless</code>, or{" "}
        <code>DENEXT_DESKTOP_HEADLESS=1</code>{" "}
        in their environment); a packaged app reads them from the environment it is started with, so
        set all three when you launch one. A strict-permissions app reads the variable without
        declaring it.
      </p>
      <Code lang="sh">
        {`denext desktop run --headless
DENEXT_DESKTOP_HEADLESS=1 LAUFEY_HEADLESS=1 LAUFEY_ACTIVATION_POLICY=accessory \\
  ./dist/MyApp.app/Contents/MacOS/MyApp`}
      </Code>
      <Callout kind="warn">
        Under a webview host that does not read <code>LAUFEY_HEADLESS</code>{" "}
        (<code>appCapabilities()</code>{" "}
        cannot tell; the runtime reference lists the release that added it), the CEF backend shows
        the window it starts with as it creates it, so a headless CEF app flashes its main window
        before <code>runDesktop</code>{" "}
        hides it, and the macOS host activates the app at launch, taking the focus from the app in
        front. A hidden page&apos;s timers are throttled on WKWebView (about once a second, never
        frozen); a window opened with <code>backgroundThrottling: false</code> keeps full speed.
      </Callout>
      <h3 id="desktop-overlay-windows">Overlay windows</h3>
      <p>
        A desktop companion, a HUD or a floating palette is a window with no chrome that never takes
        the focus from the app the user is typing in, stays on top and lets clicks through where it
        draws nothing:
      </p>
      <Code lang="ts">
        {`export default {
  desktop: {
    // No Dock icon from the first frame (macOS); give the app a tray to come back through.
    app: { activationPolicy: "accessory" },
    window: {
      width: 260, height: 300,
      frameless: true,              // no title bar or chrome
      transparent: true,            // macOS, Linux (WebKitGTK), Windows (WebView2); not CEF
      focusable: false,             // a non-activating panel: never steals the focus
      alwaysOnTop: "status",        // true ("floating") | "status" | "pop-up-menu" | "screen-saver"
      visibleOnAllWorkspaces: true, // every Space / virtual desktop
      skipTaskbar: true,            // Windows, Linux
      opacity: 1,
      overlay: true,                // Linux Wayland: a layer-shell surface (where layerShell holds)
    },
  },
};`}
      </Code>
      <p>
        At runtime the page has the same controls for its own window:{" "}
        <code>setAlwaysOnTop(true, level)</code>, <code>setWindowOpacity</code>,{" "}
        <code>setIgnoreMouseEvents(ignore, {"{ forward }"})</code>{" "}
        (Electron&apos;s click-through; without <code>forward</code>{" "}
        it is refused unless the app has a tray, since the window could never be clicked again),
        {" "}
        <code>setHitRegion(rects)</code>{" "}
        (only these rectangles, in page pixels, catch clicks: pass your character&apos;s{" "}
        <code>getBoundingClientRect()</code>), <code>setVisibleOnAllWorkspaces</code> and{" "}
        <code>setSkipTaskbar</code>, and <code>onWindowFocus</code> /{" "}
        <code>onWindowBlur</code>. Each is reported by <code>windowCapabilities()</code>{" "}
        (<code>transparent</code>, <code>nonActivating</code>, <code>opacity</code>,{" "}
        <code>clickThrough</code>, <code>clickThroughForward</code>, <code>hitRegion</code>,{" "}
        <code>visibleOnAllWorkspaces</code>, <code>skipTaskbar</code>,{" "}
        <code>alwaysOnTopLevels</code>, <code>focusEvents</code>, <code>visibleOnFullScreen</code>,
        {" "}
        <code>layerShell</code>, <code>activationPolicy</code>); <code>alwaysOnTopLevelChange</code>
        {" "}
        says an open window&apos;s level can be raised and lowered again (<code>
          setAlwaysOnTop(true, "status")
        </code>, then <code>setAlwaysOnTop(true)</code> back at{" "}
        <code>"floating"</code>), macOS today. Click-through, hit regions, every-workspace
        visibility (with{" "}
        <code>visibleOnFullScreen</code>, over other apps&apos; full-screen windows on macOS via
        {" "}
        <code>fullScreenAuxiliary</code> — pass <code>visibleOnFullScreen: true</code> to{" "}
        <code>setVisibleOnAllWorkspaces</code>, <code>openWindow</code>, or{" "}
        <code>desktop.window</code>, and check <code>windowCapabilities().visibleOnFullScreen</code>
        ), the taskbar setter and levels above <code>"floating"</code>{" "}
        need the runtime denext pins; an older runtime reports them <code>false</code> and rejects
        {" "}
        <code>unsupported</code>, with no change to the app (a <code>focusable: false</code>{" "}
        window already joins every Space on macOS and stays off the taskbar elsewhere).{" "}
        <code>openWindow({"{ overlay: true }"})</code>{" "}
        makes a desktop overlay surface on a Wayland compositor with wlr-layer-shell (wlroots
        compositors, KDE Plasma, COSMIC): above every window, on every workspace, out of the task
        list (<code>layerShell</code>); elsewhere it is an ordinary window. The Linux packages
        recommend gtk-layer-shell for it. <a href="/docs/examples">examples/companion</a> is one.
      </p>
      <p id="desktop-overlay-panels">
        On macOS a window opened with <code>overlay: true, focusable: false</code>{" "}
        is a non-activating panel where the runtime reports{" "}
        <code>nonActivating</code>: showing it again after a hide (<code>showWindow()</code>,{" "}
        <code>show()</code> on its <code>desktop.ts</code>{" "}
        handle) never takes the keyboard from the app the user is typing in, and denext never
        focuses it on its own. <code>focusWindow()</code>{" "}
        on such a panel makes it the key window (it takes typing) without activating the app or
        bringing the app&apos;s other windows forward: call it when the user clicks into a field of
        the panel. The panel joins every Space by itself;{" "}
        <code>setVisibleOnAllWorkspaces(false)</code> keeps it on the current one. The{" "}
        <a href="#desktop-backend-tray">tray panel</a>{" "}
        is different: it is meant to take typing, and takes the keyboard when it opens.
      </p>
      <p>
        On Wayland that is the only way a window stays on top, joins every workspace, keeps off the
        taskbar or never takes the focus: the compositor ignores an ordinary window&apos;s requests
        for them (KWin and Mutter focus a <code>focusable: false</code> window as it maps, so{" "}
        <code>nonActivating</code> is reported only with <code>layerShell</code>).{" "}
        <code>desktop.window.overlay: true</code>{" "}
        makes the main window one from its first frame (written to{" "}
        <code>.deno-desktop/app.json</code>; denext&apos;s runtime, left out with a warning on an
        older one), and a tray panel is one wherever <code>layerShell</code>{" "}
        is, opening at the click. GNOME has no layer-shell: there the window is an ordinary one the
        compositor places.
      </p>
      <p>
        A layer surface can be placed: <code>windowCapabilities().setPosition</code>{" "}
        is true for an overlay window where <code>layerShell</code> is, and{" "}
        <code>setWindowPosition(x, y)</code>{" "}
        sets its offset from the top-left of the display&apos;s area outside the panels (the layer
        surface&apos;s margins). GDK reports the whole display as the work area on Wayland, so keep
        clear of the edges a taskbar may be on: a tray panel opened at a click keeps 64 px from each
        edge of a display whose work area is the whole display.
      </p>
      <h3 id="desktop-multi-window">More windows</h3>
      <p>
        <code>openWindow</code> opens another window of the app on one of its pages (Electron&apos;s
        {" "}
        <code>new BrowserWindow()</code>, Tauri&apos;s{" "}
        <code>WebviewWindow</code>): a settings window, a document, an overlay. The URL is a path of
        the app, never another site. The new window&apos;s page has the app&apos;s desktop
        capabilities (or the <code>capabilities</code> subset you give it), and its own{" "}
        <code>denext/desktop/window</code>{" "}
        calls act on itself. At most 8 are open at once besides the main window and the tray panel
        (<code>desktop.app.maxWindows</code>, 1 to 64). An opened window takes{" "}
        <code>desktop.titleBar</code> as the main window does (macOS; <code>"hidden"</code> /{" "}
        <code>"hiddenInset"</code> draw the page under the traffic lights); its own{" "}
        <code>titleBar</code> overrides it, <code>"default"</code>{" "}
        keeps the OS&apos;s title bar, and a frameless window has none to style. The traffic
        lights&apos; position follows the same rule:{" "}
        <code>desktop.window.windowButtonPosition</code>{" "}
        (<code>{"{ x, y }"}</code>, the close button&apos;s top-left corner in points from the
        window&apos;s top-left) places them on the main window and every opened window, a
        window&apos;s own <code>windowButtonPosition</code> overrides it (<code>null</code>{" "}
        keeps the OS&apos;s place), and <code>setWindowButtonPosition</code>{" "}
        moves them later from a page. It is applied after the title bar style, needs denext&apos;s
        pinned runtime, and is ignored on Windows and Linux. The size limits follow it too:{" "}
        <code>desktop.minSize</code> / <code>desktop.maxSize</code>{" "}
        bound every opened window as they bound the main window, a window&apos;s own{" "}
        <code>minSize</code> / <code>maxSize</code> (<code>{"{ width, height }"}</code>{" "}
        in CSS pixels) overrides each, and a minimum larger than the maximum the window ends up with
        is refused <code>validation</code> before it opens.
      </p>
      <p>
        Pass <code>parent</code> (the id of an open app window, such as <code>"main"</code>) to{" "}
        <code>openWindow</code> or <code>windows.open</code>{" "}
        to attach the new window as a native OS child / owned window ordered directly above the
        parent (macOS <code>addChildWindow:ordered:NSWindowAbove</code>, Win32 owned{" "}
        <code>HWND</code>, Linux/X11{" "}
        <code>gtk_window_set_transient_for</code>). An attached child shares its parent&apos;s
        stacking level (including when the parent toggles{" "}
        <code>setAlwaysOnTop</code>), paints above embedded web views without needing{" "}
        <code>alwaysOnTop</code>, stays visible when the parent is unfocused while naturally sitting
        behind other apps stacked in front of the parent, and closes cleanly with its parent (firing
        its <code>onClosed</code> handlers). Feature-detect support with{" "}
        <code>windowCapabilities().childWindow</code> (<code>true</code>{" "}
        on macOS, Windows and Linux/X11; <code>false</code>{" "}
        on Wayland, CEF and older runtimes); unknown or closed parent ids reject{" "}
        <code>validation</code>.
      </p>
      <h3 id="desktop-title-options">Native title options</h3>
      <p>
        Two options change the OS&apos;s own title bar instead of replacing it with a page-drawn
        one: the native buttons, the drag area and the double-click action stay. Each OS does it
        natively; denext draws nothing.
      </p>
      <Code lang="ts">
        {`export default {
  desktop: {
    window: {
      titleVisibility: "hidden", // no title text; the title still names the window in the Dock
      toolbarStyle: "unified", // macOS: the title left-aligned in one tall bar, as in Finder
    },
  },
};`}
      </Code>
      <ul>
        <li>
          <strong>
            <code>titleVisibility: "hidden"</code>
          </strong>{" "}
          hides the title text and keeps the title bar. The window keeps its title, so it is still
          named in the Dock / taskbar, the Window menu, Mission Control and alt-tab. macOS and
          Windows hide it on every backend. On Linux only a title bar GTK draws itself can hide its
          title (client-side decorations, as on GNOME under Wayland); where the window manager draws
          the title bars (KDE Plasma, X11 window managers), and on the CEF backend, the title stays:
          {" "}
          <code>windowCapabilities().titleVisibility</code> is <code>false</code> and{" "}
          <code>setTitleVisibility("hidden")</code> rejects <code>unsupported</code>{" "}
          with the reason. The window is never switched to client-side decorations to fake it.
        </li>
        <li>
          <strong>
            <code>toolbarStyle</code>
          </strong>{" "}
          (macOS 11 and later) attaches an empty toolbar that lays the title bar out:{" "}
          <code>"unified"</code> is one tall bar with the title left-aligned (Finder, Safari),{" "}
          <code>"unifiedCompact"</code> the same, shorter, <code>"expanded"</code>{" "}
          puts the title on its own row, and <code>"automatic"</code>{" "}
          (the default) adds no toolbar. Windows and Linux have no such thing:{" "}
          <code>windowCapabilities().toolbarStyle</code> is <code>false</code>{" "}
          there, the config value is ignored, and <code>setToolbarStyle</code> rejects{" "}
          <code>unsupported</code>.
        </li>
      </ul>
      <p>
        How they combine with <code>desktop.titleBar</code>: with <code>"default"</code>{" "}
        every combination works; with <code>"hiddenInset"</code>{" "}
        the toolbar style sets the inset toolbar&apos;s style (<code>"unifiedCompact"</code>{" "}
        gives a shorter inset); <code>"hidden"</code> has no toolbar, so a toolbar style other than
        {" "}
        <code>"automatic"</code> is a config error there (use <code>"hiddenInset"</code>{" "}
        for that look), and while a toolbar style is set <code>setTitleBarStyle("hidden")</code>
        {" "}
        answers <code>false</code>. The hidden title bar styles never draw the title; a{" "}
        <code>titleVisibility</code> choice applies again under{" "}
        <code>"default"</code>. A frameless window has no title bar: either option on one is an
        error. Windows opened with <code>windows.open</code> / <code>openWindow</code>{" "}
        take both from <code>desktop.window</code> unless their own <code>titleVisibility</code> /
        {" "}
        <code>toolbarStyle</code> say, and a page changes its window&apos;s with{" "}
        <code>setTitleVisibility</code> / <code>setToolbarStyle</code> from{" "}
        <code>denext/desktop/window</code> (feature-detect with{" "}
        <code>windowCapabilities()</code>). Both need a Deno Desktop runtime with the window&apos;s
        title options; on one without them the config values are skipped with a warning and the
        setters reject <code>unsupported</code>.
      </p>
      <h3 id="desktop-window-title-bar">
        Custom title bars with <code>&lt;WindowTitleBar&gt;</code>
      </h3>
      <p>
        When you hide the native chrome with <code>desktop.titleBar: &quot;hidden&quot;</code>,{" "}
        <code>&quot;hiddenInset&quot;</code> or <code>desktop.frameless: true</code>, render{" "}
        <code>&lt;WindowTitleBar&gt;</code> from <code>denext/desktop/window</code>{" "}
        at the top of your layout. It reads <code>titleBarPreferences()</code>{" "}
        from the desktop runtime to lay out a platform-matched drag region, reserves safe-area
        padding for the macOS traffic lights (or Windows/Linux window controls), falls back to
        imperative <code>startWindowDrag()</code> on pointer down when WebKit / WebView2 skips CSS
        {" "}
        <code>-webkit-app-region: drag</code>, and renders as a harmless SSR / browser no-op when
        opened outside a desktop window.
      </p>
      <Code lang="tsx">
        {`import { WindowTitleBar } from "denext/desktop/window";

export function AppChrome({ children }: { children: unknown }) {
  return (
    <div class="app-shell">
      <WindowTitleBar title="My App">
        <button type="button" data-no-drag onClick={openQuickSwitcher}>
          Jump to…
        </button>
      </WindowTitleBar>
      {children}
    </div>
  );
}`}
      </Code>
      <p>
        A <code>capabilities</code>{" "}
        subset limits what the page&apos;s own calls are routed to. It is not a security boundary:
        every window shares the app&apos;s origin, storage and launch token, so script in a window
        opened with a subset can still reach every capability the app has (for example by calling
        the bridge as the main window). Open only the app&apos;s own trusted pages in it, and keep
        untrusted content out of the app&apos;s windows.
      </p>
      <Code lang="ts">
        {`import { getWindows, openWindow, windowHandle } from "denext/desktop/window";

const settings = await openWindow({
  url: "/settings", title: "Settings", width: 520, height: 420,
  capabilities: ["secureStore"], // optional: only these (plus its own window)
});
settings.onClosed(() => console.log("closed"));
await settings.setBounds({ x: 100, y: 100 });

await windowHandle("main").show(); // the window the app started with
console.log(await getWindows());   // [{ id: "main", kind: "main", visible, title? }, …]`}
      </Code>
      <p>
        From <code>desktop.ts</code>, <code>runDesktop()</code> resolves with{" "}
        <code>windows.open(…)</code>, <code>windows.get(id)</code> and{" "}
        <code>windows.list()</code>. Each window learns its id through a binding the runtime gives
        only the app&apos;s own documents in that window; a page that cannot say (a runtime without
        bindings) acts as the main window. A reload releases only what that window&apos;s page held
        (its tray icons, its close guard, its drops); keep-awake holds and global shortcuts are
        released when the main window&apos;s page reloads.
      </p>
      <h4 id="desktop-window-order">Stacking order, the pointer and drags between windows</h4>
      <p>
        <code>getWindowOrder()</code> from <code>denext/desktop/window</code>{" "}
        answers the app&apos;s windows as they are stacked on screen right now, the front-most
        first: <code>{"{ ids, source }"}</code>. With <code>source: "os"</code>{" "}
        it is the OS&apos;s own z-order (macOS, Windows, Linux on X11, where the runtime has{" "}
        <code>Deno.desktop.windowOrder</code>), which lists only windows that are on screen: not a
        hidden or minimized one, nor one on another Space, virtual desktop or workspace. With{" "}
        <code>source: "focus"</code>{" "}
        the OS does not tell (a Wayland session, an older runtime) and the list is the order the
        windows last had the focus in, which a window raised without the focus or an always-on-top
        window can differ from. <code>getPointer()</code>{" "}
        asks the OS where the pointer is on the screen, which mouse buttons are held and which
        window of the app a click there would reach (<code>window</code>, with the pointer in that
        window&apos;s page as <code>clientX</code> / <code>clientY</code>); it resolves{" "}
        <code>null</code> where the OS does not tell. From <code>desktop.ts</code> the same two are
        {" "}
        <code>windows.order()</code> and <code>windows.pointer()</code>.
      </p>
      <p>
        A page hears pointer events only inside its own window, so a drag from one window of the app
        to another cannot be followed from the page. <code>startDragSession()</code>{" "}
        does it from the OS: called from a <code>pointerdown</code> or <code>dragstart</code>{" "}
        handler, it samples the pointer once per frame while the button is held. The window that
        started it gets <code>onMove</code>{" "}
        (the pointer on the screen and the window under it) and an <code>ended</code>{" "}
        promise; whichever window the pointer is over hears <code>onDragSession</code> events (
        <code>enter</code>, <code>over</code>, <code>leave</code>,{" "}
        <code>drop</code>) with the pointer in its own page&apos;s coordinates and the JSON{" "}
        <code>data</code> the origin attached (on <code>enter</code> and{" "}
        <code>drop</code>). Releasing the button drops; <code>cancel()</code>{" "}
        (Escape) ends it with no drop. Nothing is drawn and nothing reaches another application or
        the OS pasteboard: draw your own drag image, and use <code>startFileDrag</code>{" "}
        to drag files out of the app.
      </p>
      <Code lang="ts">
        {`import { onDragSession, startDragSession } from "denext/desktop/window";

// The window a tab is dragged from:
tab.addEventListener("pointerdown", async () => {
  const drag = await startDragSession({
    data: { tab: tab.id },
    onMove: ({ x, y, window }) => moveGhost(x, y, window),
  });
  const end = await drag.ended; // { window, x, y, cancelled }
  if (!end.cancelled && end.window === null) openTabInNewWindow(tab.id, end.x, end.y);
});

// Every window (the origin too: a drop on itself is a drop):
onDragSession((e) => {
  if ((e.type === "enter" || e.type === "over") && e.clientX !== undefined) {
    showDropMarker(e.clientX, e.clientY!);
  }
  if (e.type === "leave") hideDropMarker();
  if (e.type === "drop") adoptTab((e.data as { tab: string }).tab, e.clientX, e.clientY);
});`}
      </Code>
      <p>
        One session runs at a time, for at most ten minutes, and only the window that started it can
        cancel it. <code>startDragSession</code> rejects <code>unsupported</code>{" "}
        where the OS does not tell the pointer (a Wayland session: a Wayland client learns the
        pointer&apos;s position only inside its own windows), <code>not_dragging</code>{" "}
        when no button is held and <code>conflict</code>{" "}
        while another session runs; fall back to a drag within one window there.
      </p>
      <h4 id="desktop-window-keys">Keys, frames and the last session</h4>
      <p>
        A window opened with a <code>key</code>{" "}
        (app-chosen, unique among the open windows; 1 to 64 letters, digits, <code>.</code>,{" "}
        <code>_</code>, <code>:</code> or{" "}
        <code>-</code>, starting with a letter or digit) is found again with{" "}
        <code>windows.byKey(key)</code>, and its frame is remembered: the bounds are saved to one
        {" "}
        <code>windows.json</code>{" "}
        in the app support folder as the window moves and when it closes, and the next time the key
        opens they fill in the bounds the call leaves out (<code>x</code>, <code>y</code>,{" "}
        <code>width</code>, <code>height</code>; <code>restoreBounds: false</code>{" "}
        keeps the call&apos;s). A saved frame is clamped onto a display connected now, so a window
        last seen on a monitor that is gone opens on one that is here. Bounds and the display are
        what is restored; macOS Spaces are not (the runtime does not report which Space a window is
        on). A corrupt or missing store is the defaults, never an error.{" "}
        <code>windows.lastSession()</code>{" "}
        lists the keyed windows that were open when the app last quit (each with its key, path and
        bounds; a window the user closed is not among them), and{" "}
        <code>desktop.app.restoreWindows: true</code>{" "}
        reopens them at launch, which also gives the packaged app <code>--allow-write</code>{" "}
        for its app support folder (without it, or the <code>fs</code> / <code>sqlite</code> /{" "}
        <code>updates</code> capability or{" "}
        <code>desktop.extraPermissions.write</code>, the save is skipped with one warning). The main
        window takes a key too: <code>desktop.window.key: "workspace"</code> (or{" "}
        <code>runDesktop({"{ window: { key } }"})</code>) saves its frame the same way and restores
        it at the next launch — the saved position, and the saved size unless{" "}
        <code>desktop.window.width</code> / <code>height</code> set one — and the key names it in
        {" "}
        <code>byKey</code>, the lifecycle hooks and <code>lastSession()</code>.
      </p>
      <p>
        <code>defaultWidth</code> / <code>defaultHeight</code> (on <code>windows.open</code>,{" "}
        <code>openWindow</code> and{" "}
        <code>desktop.window</code>) size a window only when there is no saved frame to restore: the
        key&apos;s first open, no key, or <code>restoreBounds: false</code>. The precedence is{" "}
        <code>width</code> / <code>height</code> &gt; the saved frame &gt; <code>defaultWidth</code>
        {" "}
        / <code>defaultHeight</code> &gt; the runtime&apos;s own size, each axis on its own.{" "}
        <code>windows.forget(key)</code>{" "}
        drops a key from what comes back: off Reopen Closed Window and the Dock&apos;s reopen (the
        Window menu follows) and out of <code>lastSession()</code>{" "}
        as persisted, so the next launch does not restore it; its saved frame stays, and an open
        window with the key is left alone.
      </p>
      <Code lang="ts">
        {`// desktop.ts — a "New Window" that remembers where each window was
const app = await runDesktop({ ... });
onAppMenuItem((id) => {
  if (id !== "new") return;
  const key = \`win-\${Date.now()}\`;
  app.windows.open({ url: "/", key, width: 1000, height: 700 }); // the saved frame fills in x, y
});
console.log(app.windows.lastSession()); // [{ key, url, bounds }, …] from the last quit`}
      </Code>
      <h4 id="desktop-window-lifecycle">Window lifecycle hooks and the quit</h4>
      <p>
        An extension (<code>defineDesktopExtension</code>) can follow the windows: static{" "}
        <code>onWindowOpened(info)</code>, <code>onWindowClosed(info)</code> and{" "}
        <code>onAppQuit()</code>{" "}
        hooks on the capability, or the same as subscriptions on the host its{" "}
        <code>setup(host)</code> receives (<code>host.onWindowOpened(fn)</code>,{" "}
        <code>host.onWindowClosed(fn)</code>,{" "}
        <code>host.onAppQuit(fn)</code>, each returning its unsubscribe), plus{" "}
        <code>host.windows()</code>, the open windows now. <code>info</code> is{" "}
        <code>{"{ id, kind, key? }"}</code>. <code>onWindowOpened</code>{" "}
        is also called for the windows open when the hook is added, so the main window is never
        missed. <code>onWindowClosed</code>{" "}
        fires once a window closed for good, never on a reload or a navigation (that is{" "}
        <code>onPageLoad</code>), with <code>appQuitting</code>{" "}
        true when the close is part of the app&apos;s quit: Cmd+Q,{" "}
        <code>quitApp()</code>, the OS&apos;s session end, or the last app window closing without
        {" "}
        <code>desktop.app.keepAlive</code>. <code>onAppQuit</code>{" "}
        runs after the windows&apos; closes, and the process waits for it, at most 3 seconds for
        every hook together. An error in a hook is logged and never keeps a window open or the app
        running.
      </p>
      <p>
        A guard on the runtime side, <code>host.onBeforeQuit(fn)</code> (or{" "}
        <code>app.onBeforeQuit(fn)</code> on what <code>runDesktop()</code>{" "}
        resolves with), is asked before any page&apos;s <code>onBeforeQuit</code> /{" "}
        <code>onCloseRequested</code>: returning (or resolving) <code>false</code>{" "}
        cancels the quit. The guards get 5 seconds together, the deadline a page&apos;s guards get;
        one that throws or runs past it does not cancel, so a quit is never held for good. While a
        {" "}
        <code>host.confirm</code>{" "}
        box an extension opened during the guards&apos; turn is on screen, the 5 seconds stop
        counting, so a guard can simply await the user&apos;s answer; they go on when the box
        closes. The OS session-end rules are the pages&apos;: a refusal asks the OS to stop the
        logout, which macOS ignores for an accessory app, and macOS takes no input for the app while
        a session end is pending. A session end (a logout, a shutdown) never pauses the deadline:
        its 5 seconds always run, box or not, and one that arrives while a plain quit is paused on a
        box makes the deadline count again, so a session end is never held longer than today (and
        the OS&apos;s own deadline, 10 seconds on macOS and 4 on Windows, still applies). Answer it
        without asking.
      </p>
      <p id="desktop-host-quit">
        <code>host.quit()</code> (and <code>app.quit()</code> on what <code>runDesktop()</code>{" "}
        resolves with) quits the app again, typed: the whole sequence <code>quitApp()</code>{" "}
        runs, the other guards, the pages&apos; <code>onBeforeQuit</code> /{" "}
        <code>onCloseRequested</code> and the <code>onAppQuit</code>{" "}
        hooks included, except that the caller&apos;s own guards are not asked again: it has
        decided. That suits a guard that cancels at once, asks, then quits. The approval lasts until
        the quit goes through or a new quit starts from anywhere else (the user, the OS,{" "}
        <code>quitApp()</code>), so two guards that each cancel, ask and quit again never ask each
        other round in a loop. Called while the guards are being asked, it waits for their answer
        first; called from inside the caller&apos;s own guard it rejects with <code>conflict</code>
        {" "}
        (return <code>true</code> instead). It resolves <code>true</code>{" "}
        when the app is quitting, and <code>false</code>{" "}
        when another guard or a page refused or holds the quit, or with no desktop runtime.
      </p>
      <p id="desktop-host-confirm">
        <code>host.confirm(options)</code>{" "}
        asks the user with the OS&apos;s own message box (NSAlert, TaskDialogIndirect,
        GtkMessageDialog) and your button labels: <code>message</code>, <code>detail</code>,{" "}
        <code>title</code>, <code>buttons</code> (at most 16; none is one "OK"),{" "}
        <code>defaultId</code> (Return), <code>cancelId</code> (Escape) and <code>kind</code>{" "}
        (<code>"info"</code>, <code>"warning"</code>, <code>"error"</code>). Without a{" "}
        <code>window</code> the box is app-modal, so it works with no window open, from an{" "}
        <code>onBeforeQuit</code>{" "}
        guard after the last window closed or in a tray app. Asking for a window (in a handler, the
        calling one: <code>{`window: ctx.windowId`}</code>), pass it as{" "}
        <code>window</code>: the box is then owned by and modal to that window (a sheet on macOS),
        so on Windows it opens over the window instead of behind it and Return and Escape reach it;
        a window that has closed meanwhile gets an app-modal box. It resolves the pressed
        button&apos;s index; a box dismissed without a button resolves <code>cancelId</code>, or
        {" "}
        <code>null</code> without one. Bad options reject with{" "}
        <code>validation</code>; a runtime without native message boxes (<code>
          Deno.desktop.dialog.showMessageBox
        </code>, as on an older runtime) rejects with <code>unsupported</code>.{" "}
        <code>host.openWindow(options)</code> opens a window exactly as <code>desktop.ts</code>
        &apos;s <code>windows.open</code>{" "}
        does (the same options, keys and window limit) and returns it, so an extension can show a
        window from a tray item or a timer.
      </p>
      <Code lang="ts">
        {`// desktop/extensions/jobs.ts — ask before quitting with a job running, even with no window open
import { defineDesktopExtension } from "denext/desktop";

export default defineDesktopExtension({
  name: "jobs",
  methods: { /* … */ },
  setup: (host) => {
    host.onBeforeQuit(async () => {
      if (!jobs.running()) return true;
      const choice = await host.confirm({
        message: "A job is still running. Quit anyway?",
        detail: "The job stops and its progress is lost.",
        buttons: ["Quit", "Show Job", "Cancel"],
        defaultId: 2,
        cancelId: 2,
        kind: "warning",
      }).catch(() => 0); // no message boxes on this runtime: quit
      if (choice === 1) host.openWindow({ url: "/jobs", key: "jobs" });
      return choice === 0;
    });
  },
});`}
      </Code>
      <Code lang="ts">
        {`// desktop/extensions/shells.ts — cancel at once, ask, then quit for real
host.onBeforeQuit(() => {
  if (!shells.busy()) return true;
  void (async () => {
    const choice = await host.confirm({ message: "End the running shells?", buttons: ["Quit", "Cancel"], cancelId: 1 });
    if (choice === 0) await host.quit(); // this guard is not asked again
  })();
  return false;
});`}
      </Code>
      <Code lang="ts">
        {`// desktop/extensions/sessions.ts — one resource per window, let go with the window
import { defineDesktopExtension } from "denext/desktop";

const sessions = new Map<string, Session>();
export default defineDesktopExtension({
  name: "sessions",
  methods: { /* … */ },
  onWindowOpened: ({ id }) => void sessions.set(id, startSession()),
  onWindowClosed: async ({ id, appQuitting }) => {
    await sessions.get(id)?.end({ flush: !appQuitting });
    sessions.delete(id);
  },
  onAppQuit: () => pool.close(), // awaited, 3 s at most
  setup: (host) => {
    host.onBeforeQuit(async () => !(await hasUnsavedWork())); // false keeps the app running
  },
});`}
      </Code>
      <p id="desktop-background-throttling">
        A window&apos;s page keeps running while the window is hidden, minimized or covered, with
        its timers slowed to about once a second (Electron&apos;s default). For a hidden window that
        does the app&apos;s background work, <code>backgroundThrottling: false</code> (in{" "}
        <code>openWindow</code> or{" "}
        <code>windows.open</code>, at creation only) keeps its timers at their rate. Both need
        denext&apos;s Deno Desktop runtime: under an older one, on macOS, the system WebView froze a
        page created hidden about a second after it loaded (no timers, events or sockets until the
        window showed), and it ignores the option. The Windows and Linux system WebViews and the CEF
        backend throttle a hidden page without freezing it either way. The main window is the one
        the runtime starts with, which is always throttled.
      </p>
      <p id="desktop-macos-hidden-mode">
        On macOS&apos;s system WebView, how a window is hidden decides whether that holds:{" "}
        <code>macosHiddenMode</code> (in <code>openWindow</code>, <code>windows.open</code> or{" "}
        <code>desktop.window</code>, at creation only) is <code>"invisible"</code>{" "}
        by default, which keeps a hidden window ordered in but invisible (transparent, clicks
        passing through, out of window cycling and Mission Control), so a{" "}
        <code>backgroundThrottling: false</code> page keeps its timers&apos; rate;{" "}
        <code>"orderOut"</code>{" "}
        really removes the window, and macOS then throttles its page. Other platforms ignore it.
        {" "}
        <code>desktop.window.macosHiddenMode</code>{" "}
        is also written to the packaged app&apos;s start window, so the main window takes it over
        hidden the same way. It needs a Deno Desktop runtime with the macOS hidden mode: under one
        without it the option has no effect, and packaging warns about the config key.
      </p>
      <h4 id="desktop-window-menu">The standard window items</h4>
      <p>
        <code>desktop.menu.window</code>{" "}
        adds a "Window" submenu to the application menu, each item its own opt-in:{" "}
        <code>newWindow: "/"</code> (New Window, Cmd/Ctrl+N, opens that path with a fresh{" "}
        <code>window-N</code> key, the lowest not open, so a reopened window gets its frame back;
        {" "}
        <code>runDesktop({"{ newWindow: (ctx) => ({ url, key }) }"})</code> in{" "}
        <code>desktop.ts</code> supplies the window instead, with{" "}
        <code>ctx.suggestedKey</code>, the open windows and the configured path, or{" "}
        <code>undefined</code> to open nothing), <code>reopenClosed: true</code>{" "}
        (Reopen Closed Window, Cmd/Ctrl+Shift+T as in Chromium and Safari: the keyed windows the
        user closed, most recent first, opened again as pages with their keys and frames — a
        resource an extension disposed with the window does not come back — a quit&apos;s closes are
        not remembered; <code>reopenClosed: "list"</code>{" "}
        makes it a submenu of them instead, by title, most recent first, at most 10, each reopening
        its own window, the first with Cmd/Ctrl+Shift+T) and <code>list: true</code>{" "}
        (the open windows by title, key or id, each showing and focusing its window). A
        window&apos;s title in these lists follows its page: its <code>document.title</code>{" "}
        as it changes, or a <code>setWindowTitle</code>{" "}
        call. Under denext&apos;s runtime the menu&apos;s clicks arrive app-wide (<code>
          Deno.desktop
        </code>&apos;s{" "}
        <code>"menuclick"</code>), whichever window is key and after the main window has closed. An
        older runtime delivers them through the main window only, so there the menu answers while
        the main window is open or hidden, and not once it has closed for good. On macOS the submenu
        starts with Minimize and Zoom and ends with Bring All to Front, as the OS&apos;s Window menu
        does. A page&apos;s <code>setAppMenu</code>{" "}
        keeps its menu: the items join its own "Window" submenu when it has one (matched ignoring
        case and a <code>&amp;</code>{" "}
        mnemonic; on macOS it is then titled "Window"), after a separator, else the submenu is
        appended; the backend answers these items itself, so <code>onAppMenuItem</code>{" "}
        never sees them.
      </p>
      <p id="desktop-close-window-item">
        denext adds no Close Window item or Cmd+W of its own. Under denext&apos;s pinned runtime
        every macOS menu bar (the managed one, a page&apos;s <code>setAppMenu</code>{" "}
        and each window&apos;s bar) gets Close Window (Cmd+W, which asks the window&apos;s close
        handlers as its close button does, so <code>onCloseRequested</code> sees it with{" "}
        <code>reason: "close"</code>) unless an item already closes the window (a{" "}
        <code>{'{ role: "close" }'}</code>) or takes plain Cmd+W: at the end of a "File" submenu,
        else at the top of the "Window" submenu (above Minimize and Zoom, and denext&apos;s items),
        else in a "Window" submenu of its own. To give Cmd+W another meaning, bind it to an item of
        your own (<code>accelerator: "CommandOrControl+W"</code>).
      </p>
      <p id="desktop-window-menu-items">
        <code>items: [{"{ id, label, accelerator? }"}]</code>{" "}
        adds the app&apos;s own items to the same submenu, after denext&apos;s and before the window
        list (at most 32; ids unique, at most 128 characters). Their clicks go to the backend, not
        the pages: <code>runDesktop({"{ onWindowMenuItem: (id, { keyWindow }) => … }"})</code>{" "}
        and an extension&apos;s <code>host.onWindowMenuItem(fn)</code>{" "}
        are each called once per click, with the item&apos;s <code>id</code> and the key window as
        {" "}
        <code>{"{ id, key? }"}</code>{" "}
        (the app window focused last, with its app key when it was opened with one), or{" "}
        <code>null</code>{" "}
        when no window is open. In the native menu the ids carry a reserved prefix, so they never
        collide with a page&apos;s items (a page&apos;s <code>setAppMenu</code>{" "}
        may not use it), and no page&apos;s queue sees these clicks. With no window open the clicks
        still arrive under denext&apos;s runtime; on an older runtime the items work only while the
        main window is open.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default { desktop: { menu: { window: { newWindow: "/", reopenClosed: true, list: true } } } };

// desktop.ts — give New Window its own key and page
const app = await runDesktop({
  newWindow: ({ suggestedKey }) => ({ url: "/workspace", key: suggestedKey, title: "Workspace" }),
});

// The app's own item: denext.config.ts
// desktop: { menu: { window: { items: [{ id: "end", label: "Close Window and End Its Jobs", accelerator: "CommandOrControl+Shift+W" }] } } }
// desktop.ts — one call per click, with the key window (null with none open)
await runDesktop({
  onWindowMenuItem: (id, { keyWindow }) => {
    if (id === "end" && keyWindow) endJobsAndClose(keyWindow.id);
  },
});`}
      </Code>
      <h4 id="desktop-custom-menus">The app&apos;s own top-level menus</h4>
      <p>
        <code>desktop.menu.menus</code> adds top-level menus beside the managed ones, each{" "}
        <code>{"{ id, label, after?, items }"}</code>. Unlike a page&apos;s{" "}
        <code>setAppMenu</code>, they never replace the managed menus: with no page menu the bar is
        the managed one — on macOS the app menu (About, Hide, Hide Others, Show All, Quit) and Edit
        (the standard editing roles, which the editing shortcuts need), then the custom menus and
        Window; on Windows and Linux the custom menus and Window, if it has items — and with a page
        menu they are placed among its submenus. <code>after</code> names the menu one goes after:
        {" "}
        <code>"app"</code> (the macOS app menu; elsewhere the start of the bar),{" "}
        <code>"file"</code>, <code>"edit"</code>, <code>"view"</code> (the default) or{" "}
        <code>"window"</code> (matched by label, ignoring case and a <code>&amp;</code>{" "}
        mnemonic). One the bar does not have falls back to the one before it, so <code>"view"</code>
        {" "}
        with no View menu is <code>"edit"</code>. Items are{" "}
        <code>{"{ id, label, accelerator?, enabled?, checked?, type?, group?, icon? }"}</code>:{" "}
        <code>type: "checkbox"</code> toggles <code>checked</code> on a click,{" "}
        <code>type: "radio"</code> checks itself and unchecks the rest of its <code>group</code>
        {" "}
        (by default the radio items of the same submenu without a group); submenus are{" "}
        <code>{"{ label, items }"}</code>, separators <code>{'{ type: "separator" }'}</code>{" "}
        and standard items{" "}
        <code>{"{ role }"}</code>. Item ids are unique across every custom menu (at most 16 menus,
        500 entries each). A menu shows its checkmarks as checkmarks on every OS: the runtime&apos;s
        menus have no radio-dot style.
      </p>
      <p>
        At runtime the page (<code>denext/desktop/app</code>) and the backend (what{" "}
        <code>runDesktop</code>{" "}
        resolves with, an extension&apos;s host) change them with the same calls:{" "}
        <code>setMenu(menuId, {"{ label?, after?, items }"})</code>{" "}
        replaces a menu&apos;s entries, adds a menu (a <code>label</code> is required then) or, with
        {" "}
        <code>null</code>, removes one;{" "}
        <code>setMenuItemState(itemId, {"{ checked?, enabled?, label? }"}, {"{ windowId? }"})</code>
        {" "}
        changes one item, app-wide or, with <code>windowId</code> (a page&apos;s own from{" "}
        <code>currentWindowId()</code>), for that window only. Once the app uses any of this, every
        app window gets a menu bar of its own built with its state: on macOS the OS menu bar shows
        the key window&apos;s (the runtime swaps it as windows take the focus), on Windows and Linux
        each window&apos;s own bar shows its own (no overlay or frameless window gets one there; the
        tray panel never does). An item&apos;s state for a window is its definition, then the
        app-wide state, then the state set for that window, so a window with nothing of its own
        shows the app-wide state. Where the runtime has an app-level menu (<code>
          appCapabilities().appLevelMenu
        </code>), macOS shows the app-wide state while no window with a menu is key, with every
        window closed for one. A checkbox or radio click changes the state where it came from: for
        the key window when its <code>checked</code>{" "}
        was set for that window, else app-wide. A window&apos;s state goes when it closes. Until the
        app uses custom menus or Window-menu items, the menu is set on the main window only, as
        before.
      </p>
      <p id="desktop-window-menu-app-items">
        <code>setWindowMenuAppItems(items)</code> (a page, for its own window) and{" "}
        <code>setWindowMenuAppItems(windowId, items)</code>{" "}
        (the backend, for any window) put a window&apos;s own items in the Window menu, below the
        window list after a separator (on macOS before Bring All to Front), shown while that window
        is key: <code>{"{ id, label, checked?, enabled?, accelerator? }"}</code> or{" "}
        <code>{'{ type: "separator" }'}</code>, at most 64. Each call replaces the list,{" "}
        <code>null</code>{" "}
        clears it, and it goes when the window closes — one item per document of an MDI window with
        a checkmark on the active one, say, then Cascade and Tile with <code>enabled</code>{" "}
        following the documents.
      </p>
      <p>
        Clicks on both arrive with the key window: in the pages through{" "}
        <code>onAppMenuItem((id, info) =&gt; …)</code>, whose <code>info</code> carries{" "}
        <code>kind</code> (<code>"appMenu"</code> for the page&apos;s own items,{" "}
        <code>"menu"</code>, <code>"windowMenu"</code>), <code>keyWindow</code>{" "}
        (<code>{"{ id, key? }"}</code> or <code>null</code>), a custom item&apos;s <code>menu</code>
        {" "}
        and a checkbox&apos;s or radio item&apos;s new <code>checked</code>{" "}
        (the menu shows it already) — a custom item&apos;s click reaches every window&apos;s page, a
        window&apos;s own item only that window&apos;s — and in the backend through{" "}
        <code>runDesktop({"{ onAppMenuItem: (id, ctx) => … }"})</code> and{" "}
        <code>host.onAppMenuItem(fn)</code>, once per click each.{" "}
        <code>appCapabilities().customMenus</code>{" "}
        says whether the calls work here; without an application menu they reject{" "}
        <code>unsupported</code>.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default { desktop: { menu: {
  window: { list: true },
  menus: [{ id: "view-mode", label: "Layout", after: "view", items: [
    { id: "free", label: "Free-form", type: "radio", group: "layout", checked: true },
    { id: "tabs", label: "Tabbed", type: "radio", group: "layout" },
    { type: "separator" },
    { id: "toolbar", label: "Show Toolbar", type: "checkbox", checked: true },
  ] }],
} } };

// A page: its own layout, and one Window-menu item per document
import { onAppMenuItem, setMenuItemState, setWindowMenuAppItems } from "denext/desktop/app";
import { currentWindowId } from "denext/desktop/window";

const me = await currentWindowId();
await setMenuItemState("tabs", { checked: true }, { windowId: me }); // this window only
await setWindowMenuAppItems([
  ...docs.map((d) => ({ id: \`doc:\${d.id}\`, label: d.title, checked: d.id === active })),
  { type: "separator" },
  { id: "cascade", label: "Cascade", enabled: docs.length > 1 },
  { id: "tile-v", label: "Tile Vertically", enabled: docs.length > 1 },
]);
onAppMenuItem((id, { kind, keyWindow, checked }) => {
  if (kind === "menu" && keyWindow?.id !== me) return; // another window's turn
  if (id === "free" || id === "tabs") setLayout(id);
  if (id === "toolbar") showToolbar(checked === true);
  if (id.startsWith("doc:")) activate(id.slice(4));
});`}
      </Code>
      <h3 id="desktop-drag-and-drop">Files dragged in and out</h3>
      <p>
        <code>onFileDrop</code>{" "}
        calls its handler once per drop with a READ-ONLY handle for each file or folder (a folder
        handle reads recursively inside it), plus where it was dropped in the page&apos;s CSS
        pixels. A dropped path is untrusted input like an opened file, so the page reads it through
        the handle (with the <code>fs</code>{" "}
        capability), never by path. The page keeps its own DOM drag events for a hover style; on
        Windows&apos; WebView2 the paths arrive only with the drop, and on Wayland a CEF window gets
        no paths from a drop (use the <code>webview</code> backend there).{" "}
        <code>startFileDrag(items)</code>{" "}
        drags files out to another app or the desktop, as a copy: call it from the page&apos;s{" "}
        <code>dragstart</code> (after{" "}
        <code>preventDefault()</code>) while the button is held. It takes picked handles or files in
        the app&apos;s own folders (<code>"data"</code>, <code>"cache"</code>,{" "}
        <code>"documents"</code>), never a raw path, and resolves <code>"dropped"</code>,{" "}
        <code>"cancelled"</code> or <code>"failed"</code>. On Wayland <code>"failed"</code>{" "}
        is a normal outcome rather than an error: under denext&apos;s runtime a drag with the
        pointer off the app&apos;s windows reports it, where GTK used to end the process, and so
        does every drag under CEF, which needs an X11 display to start one (<code>fileDragOut</code>
        {" "}
        in <code>windowCapabilities()</code> is <code>false</code> there; use the{" "}
        <code>webview</code>{" "}
        backend). With no button held, a WebKitGTK window under the pointer ends it{" "}
        <code>"cancelled"</code> instead.
      </p>
      <Code lang="ts">
        {`import { onFileDrop, startFileDrag } from "denext/desktop/window";
import { readFile } from "denext/mobile";

onFileDrop(async ({ files }) => {
  for (const f of files.filter((f) => f.kind === "file")) {
    show(f.name, await readFile("", { directory: { picked: f.handle } }));
  }
});

exportRow.addEventListener("dragstart", (e) => {
  e.preventDefault();
  void startFileDrag([{ directory: "cache", path: "export/report.pdf" }]);
});`}
      </Code>
      <h3 id="desktop-share">The share sheet</h3>
      <p>
        Where <code>windowCapabilities().share</code> holds, <code>denext/mobile</code>&apos;s{" "}
        <code>share()</code> opens the OS share sheet over the window for a <code>text</code> or
        {" "}
        <code>url</code> (macOS <code>NSSharingServicePicker</code>, Windows{" "}
        <code>DataTransferManager</code>), as it opens the phone&apos;s in the Capacitor shell; on
        Linux, which has no share sheet, it keeps its web path (<code>navigator.share</code>, else a
        copy to the clipboard). <code>shareFromWindow</code> from <code>denext/desktop/window</code>
        {" "}
        also shares files (picked handles or files in the app&apos;s folders, as for{" "}
        <code>startFileDrag</code>; never a raw path) and points the macOS sheet at <code>x</code> /
        {" "}
        <code>y</code>. It resolves the outcome: <code>"completed"</code> (with the{" "}
        <code>target</code> where macOS names it), <code>"shown"</code> (Windows reports no more),
        {" "}
        <code>"cancelled"</code>, <code>"not_supported"</code> or{" "}
        <code>"failed"</code>; a file the app may not read rejects <code>forbidden</code>.{" "}
        <code>windowCapabilities().share</code> says whether there is a sheet.
      </p>
      <Code lang="ts">
        {`import { shareFromWindow } from "denext/desktop/window";

const { outcome } = await shareFromWindow({
  title: "Q3 report",
  files: [{ directory: "documents", path: "reports/q3.pdf" }],
});`}
      </Code>

      <h3 id="desktop-web-views">Embedded web views</h3>
      <p>
        <code>createWebView</code> from <code>denext/desktop/window</code>{" "}
        places another site&apos;s page inside the app&apos;s window: a native browser view of its
        own, above the page, at a rectangle the page chooses (CSS pixels from the top-left of the
        window&apos;s page viewport). Use it for what an <code>&lt;iframe&gt;</code>{" "}
        can&apos;t do: a site that refuses to be framed, its own cookies and history, a screenshot
        of it, a script run in it. The view belongs to the window that created it and closes with
        it; a reload or navigation of the window&apos;s page does not close it.{" "}
        <code>desktop.ts</code> gets the same call on a window handle,{" "}
        <code>windows.get("main")!.createWebView(…)</code> (or a window from{" "}
        <code>windows.open</code>), for a view the backend owns: its events reach that handle only,
        and the page cannot drive it.
      </p>
      <Code lang="ts">
        {`import {
  attachWebView,
  createWebView,
  webViewCapabilities,
} from "denext/desktop/window";

const caps = await webViewCapabilities();
if (caps.supported) {
  const tile = document.querySelector("#docs-tile")!;
  const view = await createWebView({
    url: "https://docs.example/start",
    bounds: { x: 0, y: 0, width: 0, height: 0 }, // attachWebView sets them
    partition: "ephemeral:docs", // in memory, gone when the app exits
    allowPopups: "deny",
  });
  const detach = attachWebView(view, tile); // follows the tile; returns the detach
  view.on("title", ({ title }) => (tile.title = title));
  view.on("new-window", ({ url }) => console.log("blocked popup", url));
  view.on("closed", () => detach());
  // later, when the tile unmounts:
  await view.close();
} else {
  // the iframe path
}`}
      </Code>
      <ul>
        <li>
          <strong>Isolation.</strong>{" "}
          The view never gets the desktop bridge (no token, no binding, no app scheme), its storage
          is never the app&apos;s, and its navigations never reach the window&apos;s navigation
          guard (<code>onWillNavigate</code>). It only loads <code>http:</code> and{" "}
          <code>https:</code>: <code>createWebView</code> and <code>navigate</code> reject{" "}
          <code>not_allowed_url</code> for any other scheme and for the app&apos;s own origin (its
          {" "}
          <code>desktop.app.origin</code>, the loopback origin its pages are served from, the dev
          server), and inside the view a navigation to another scheme is cancelled.{" "}
          <code>evaluate</code> and <code>capture</code>{" "}
          are the page&apos;s; nothing in the view can reach them.
        </li>
        <li>
          <strong>
            <code>evaluate(script)</code>
          </strong>{" "}
          runs a classic script in the view&apos;s main frame and resolves its completion value as
          JSON (<code>undefined</code> is <code>null</code>; a throw rejects{" "}
          <code>error</code>, a value JSON can&apos;t hold{" "}
          <code>not_serializable</code>). It runs in an isolated world named{" "}
          <code>laufey-webview</code>: it shares the DOM, but none of the page&apos;s globals (a
          page variable, a page function or a prototype the page patched is not seen), and no
          Content-Security-Policy of the page refuses it. A promise completion value is awaited,
          except on WKWebView (macOS) and WebKitGTK (Linux) under a page CSP that refuses{" "}
          <code>eval</code>: there the engine&apos;s own evaluate runs the script and returns the
          completion value as it is, so a promise rejects <code>not_serializable</code>{" "}
          — end the script with a plain value on such pages.
        </li>
        <li>
          <strong>Partitions.</strong> <code>partition</code> names the view&apos;s storage (default
          {" "}
          <code>"webview:default"</code>; 1 to 64 letters, digits, <code>.</code>, <code>_</code>,
          {" "}
          <code>:</code> or{" "}
          <code>-</code>, starting with a letter or digit). Views with the same partition share
          cookies and storage. <code>"ephemeral"</code>, or a name starting with{" "}
          <code>"ephemeral:"</code>, is kept in memory and gone when the app exits; any other name
          is persistent, stored apart from the app&apos;s own data. Where the engine can&apos;t keep
          a named store (WKWebView before macOS 14) a persistent name is served in memory.
        </li>
        <li>
          <strong>Popups, downloads and permissions.</strong> <code>allowPopups</code> —{" "}
          <code>"same-view"</code> (default) loads a popup&apos;s URL in this view,{" "}
          <code>"browser"</code> opens it in the system browser, <code>"deny"</code>{" "}
          opens nothing and fires <code>new-window</code> <code>{`{ url, disposition }`}</code>{" "}
          (<code>"popup"</code> when the page asked for window features, else <code>"tab"</code>),
          {" "}
          <code>"window"</code> opens it in a window of its own (see{" "}
          <a href="#desktop-web-views-popups">Popups, tabs and browsing data</a>).{" "}
          <code>downloads</code> — <code>"deny"</code> (default) cancels them, <code>"ask"</code>
          {" "}
          shows the OS save panel, <code>"browser"</code> hands the URL to the system browser,{" "}
          <code>"app"</code> hands each download to the app (see{" "}
          <a href="#desktop-web-views-downloads">Downloads and permission requests</a>).{" "}
          <code>permissions</code> — <code>"deny"</code>{" "}
          (default) refuses camera, microphone, location and notification requests without a prompt,
          {" "}
          <code>"ask"</code> asks the user, naming the site, <code>"app"</code>{" "}
          asks the view&apos;s permission handler; the object form{" "}
          <code>{`{ prompts, clipboardRead, clipboardWrite }`}</code>{" "}
          also sets the clipboard (see below). <code>contextMenu</code> — <code>"native"</code>{" "}
          (default) or <code>"app"</code>. <code>userAgent</code>{" "}
          replaces the engine&apos;s user agent for this view.
        </li>
        <li>
          <strong>Events.</strong> <code>view.on(event, fn)</code> returns the unsubscribe:{" "}
          <code>title</code>, <code>url</code> (with <code>canGoBack</code> /{" "}
          <code>canGoForward</code>), <code>load</code> (<code>"loading"</code> →{" "}
          <code>"interactive"</code> → <code>"complete"</code>, or <code>"failed"</code> with an
          {" "}
          <code>error.code</code> of <code>"network"</code>, <code>"dns"</code>, <code>"tls"</code>,
          {" "}
          <code>"blocked"</code>, <code>"aborted"</code> or <code>"failed"</code>),{" "}
          <code>console</code>, <code>focus-change</code>, <code>new-window</code>,{" "}
          <code>find-result</code>, <code>context-menu</code>, <code>keydown</code>,{" "}
          <code>keyup</code> (see <a href="#desktop-web-views-keys">Keys and focus</a>),{" "}
          <code>will-download</code>, <code>download</code> and <code>permission-request</code> (see
          {" "}
          <a href="#desktop-web-views-downloads">Downloads and permission requests</a>) and{" "}
          <code>closed</code>, which comes once, last.
        </li>
        <li>
          <strong>It draws above the page.</strong>{" "}
          The native view covers every bit of HTML under its rectangle, menus and dialogs included:
          see <a href="#desktop-web-views-stacking">How web views stack and overlap</a>.
        </li>
        <li>
          <strong>Focus.</strong> <code>view.focus()</code>{" "}
          moves the keyboard into the view (bringing its window forward). <code>view.blur()</code>
          {" "}
          hands it back to the app&apos;s page without activating the app or moving a window. When
          {" "}
          <code>focus-change</code> reports <code>focused: false</code>{" "}
          the keyboard has left it (a click outside, or Tab past its end): focus the next element of
          the page yourself. Global shortcuts and app-menu accelerators still fire while the view
          has the focus; the page&apos;s own <code>keydown</code> listeners do not. See{" "}
          <a href="#desktop-web-views-keys">Keys and focus</a>.
        </li>
        <li>
          <strong>Lifecycle.</strong> <code>close()</code>{" "}
          when the tile unmounts; views also close with their window. After <code>closed</code>{" "}
          every call on the handle rejects{" "}
          <code>closed</code>. A view outlives a reload of the window&apos;s page, which can&apos;t
          reach it again, so close views before reloading.
        </li>
        <li>
          <strong>
            <code>attachWebView(view, element, options?)</code>
          </strong>{" "}
          keeps the view on the element&apos;s border box: it follows resizes, scrolling in any
          scroller, window resizes and display scale changes, with at most one{" "}
          <code>setBounds</code>{" "}
          per animation frame, only when the rectangle changed. It hides the view while the element
          is out of the document,{" "}
          <code>display: none</code>, zero-sized or out of view (scrolled away, clipped by a
          scroller) and shows it again when it is back, so it owns the view&apos;s visibility while
          attached. The bounds it sets are the element&apos;s visible part: its box cut to the
          viewport and to every scroll container around it, so the view never covers what is outside
          them (<code>clip: false</code> keeps the whole box; <code>hideWhenOutOfView: false</code>
          {" "}
          with it keeps a view shown while scrolled away). It returns the attachment: call it (or
          {" "}
          <code>attachment.detach()</code>) to stop following and leave the view open; it also stops
          when the view closes.
        </li>
        <li>
          <strong>Moves by transform.</strong> A CSS <code>transform</code>{" "}
          on the element or an ancestor (a panel sliding in, a sheet, a carousel) moves it without
          any resize or scroll, so the default attachment doesn&apos;t see it.{" "}
          <code>attachWebView(view, el, {`{ follow: "frame" }`})</code>{" "}
          measures on every animation frame while a CSS transition or animation runs on the element
          or one of its ancestors (from its <code>transitionrun</code> / <code>animationstart</code>
          {" "}
          until none runs there) and does nothing between them: no polling while idle. A move no
          event reports — a transform set from script, a Web Animations{" "}
          <code>element.animate()</code> — needs{" "}
          <code>attachment.relayout()</code>, which measures once at the next frame.
        </li>
        <li>
          <strong>Limits and gating.</strong> A window hosts at most{" "}
          <code>desktop.webViews.limit</code> views (default 8, up to 32, the page&apos;s and{" "}
          <code>desktop.ts</code>&apos;s together); one more rejects <code>limit</code>.{" "}
          <code>desktop.webViews.allowedOrigins</code> (exact origins) narrows what{" "}
          <code>createWebView</code> and <code>navigate</code>{" "}
          accept. Web views need a Deno Desktop runtime and engine that host them:{" "}
          <code>webViewCapabilities()</code> answers <code>supported</code>, the engine, and whether
          {" "}
          <code>capture</code>, <code>evaluate</code>, <code>zOrder</code>, <code>zoom</code>,{" "}
          <code>find</code>, <code>devTools</code>, <code>contextMenu</code>, <code>print</code>,
          {" "}
          <code>clipboard</code>, <code>menuAccelerators</code>, <code>unhandledKeys</code>,{" "}
          <code>forwardKeys</code>, <code>blur</code>, <code>keyUp</code>,{" "}
          <code>forwardKeysBeforeMenu</code>, <code>downloadEvents</code>,{" "}
          <code>downloadPause</code>, <code>permissionRequests</code>, <code>popupWindows</code> and
          {" "}
          <code>clearBrowsingData</code> work (a feature reported <code>false</code> rejects{" "}
          <code>unsupported</code>). On a runtime without web views it answers{" "}
          <code>supported: false</code> and <code>createWebView</code> rejects{" "}
          <code>unsupported</code>: keep an iframe path behind that check.
        </li>
      </ul>
      <h4 id="desktop-web-views-downloads">Downloads and permission requests</h4>
      <p>
        With <code>downloads: "app"</code>{" "}
        each download the view&apos;s page starts comes to the app instead of a policy: the handle
        fires <code>will-download</code>{" "}
        once per download with its item, and nothing is written until the app answers it (
        Electron&apos;s <code>will-download</code>). With <code>permissions: "app"</code> (or{" "}
        <code>{`{ prompts: "app" }`}</code>) each camera, microphone, screen, location, notification
        or other request goes to the handler set with{" "}
        <code>view.setPermissionRequestHandler(handler)</code> (Electron&apos;s{" "}
        <code>setPermissionRequestHandler</code>). Both need a runtime and engine that report them:
        {" "}
        <code>webViewCapabilities().downloadEvents</code>, <code>downloadPause</code> and{" "}
        <code>permissionRequests</code>; elsewhere the create rejects <code>unsupported</code>.{" "}
        <code>desktop.ts</code>&apos;s handle (
        <code>win.createWebView</code>) has the same events and handler.
      </p>
      <Code lang="ts">
        {`const view = await createWebView({
  url: "https://files.example",
  bounds,
  downloads: "app",
  permissions: "app",
});
view.on("will-download", async (item) => {
  // item.id, url, filename (a bare name), mimeType?, totalBytes?
  await item.save({ directory: "documents", path: \`Downloads/\${item.filename}\` });
  item.on("updated", (i) => progress(i.receivedBytes, i.totalBytes, i.paused));
  item.on("done", ({ state, reason }) => state === "completed" ? item.reveal() : warn(reason));
});
view.setPermissionRequestHandler(({ origin, permissions, frame }) =>
  origin === "https://meet.example" && frame?.isMain !== false &&
  permissions.every((p) => p === "camera" || p === "microphone")
);`}
      </Code>
      <ul>
        <li>
          <strong>The item.</strong> <code>id</code>, <code>url</code>, <code>filename</code>{" "}
          (the suggested name, already a bare file name), <code>mimeType</code> and{" "}
          <code>totalBytes</code> when known, and live <code>receivedBytes</code>,{" "}
          <code>state</code> (<code>"requested"</code>, <code>"progressing"</code>,{" "}
          <code>"completed"</code>, <code>"cancelled"</code>, <code>"interrupted"</code>),{" "}
          <code>path</code> (once decided), <code>paused</code> and <code>canResume</code>.{" "}
          <code>save(target)</code>, <code>saveAs()</code>{" "}
          (the OS save panel; dismissing it cancels), <code>cancel()</code>, <code>pause()</code>
          {" "}
          and <code>resume()</code> (also restarts an interrupted download whose{" "}
          <code>canResume</code>{" "}
          is true) each resolve once the runtime took them and reject with the desktop error shape:
          {" "}
          <code>validation</code>{" "}
          (a download that is over, an action its state doesn&apos;t take, a bad target),{" "}
          <code>forbidden</code>, <code>unsupported</code>, <code>closed</code>,{" "}
          <code>failed</code>. <code>item.on("updated", fn)</code>{" "}
          fires on each progress event, pause and resume; <code>item.on("done", fn)</code>{" "}
          once, with <code>{`{ state, reason?, path? }`}</code> (<code>"completed"</code>,{" "}
          <code>"cancelled"</code> or an <code>"interrupted"</code>{" "}
          it can&apos;t resume from). Each returns the unsubscribe. The raw <code>download</code>
          {" "}
          event carries every runtime event of every download, for apps that want the stream.
        </li>
        <li>
          <strong>Nothing waits forever — or detach to keep downloading.</strong>{" "}
          A download requested while nothing listens to <code>will-download</code>{" "}
          is cancelled at once. Closing the view normally cancels its downloads (their{" "}
          <code>done</code> fires with <code>"cancelled"</code> before{" "}
          <code>closed</code>). To let an accepted download outlive its originating web view, pass
          {" "}
          <code>{`{ keepAliveAfterViewClose: true }`}</code> to <code>item.save()</code> /{" "}
          <code>item.saveAs()</code>, or call <code>item.detach()</code> /{" "}
          <code>view.detachDownload(item.id)</code>: detached downloads keep emitting{" "}
          <code>updated</code> and <code>done</code> events and continue accepting{" "}
          <code>pause()</code>, <code>resume()</code>, and <code>cancel()</code>{" "}
          after the view closes. A reload or navigation of the window&apos;s page cancels its
          views&apos; downloads still waiting for an answer and refuses their pending permission
          requests: the page that would have answered is gone.
        </li>
        <li>
          <strong>
            What <code>save()</code> accepts from a page.
          </strong>{" "}
          Never an absolute path: <code>{`{ directory, path }`}</code> with the rules the{" "}
          <code>fs</code> capability and <code>startFileDrag</code> use. <code>directory</code>{" "}
          <code>"data"</code>, <code>"cache"</code> or <code>"documents"</code> with{" "}
          <code>path</code> a file relative to that app folder (its missing folders are made; no
          {" "}
          <code>..</code> or symlink out of it, never the runtime&apos;s own folders); or{" "}
          <code>{`{ picked: handle }`}</code> from <code>saveFile</code> (the file itself,{" "}
          <code>path: ""</code>) or <code>pickFolder</code> (<code>path</code>{" "}
          a file in that folder). A read-only handle (an opened or dropped file) is{" "}
          <code>forbidden</code>. There is no Downloads-folder shortcut: use <code>saveAs()</code>,
          {" "}
          <code>saveFile</code> or a picked folder for a place of the user&apos;s choosing. In{" "}
          <code>desktop.ts</code> <code>save(path)</code>{" "}
          takes an absolute path (its folder must exist, a file there is replaced, and the app needs
          write permission for it).
        </li>
        <li>
          <strong>
            <code>reveal()</code>
          </strong>{" "}
          shows the saved file in Finder, Explorer or the file manager; it rejects{" "}
          <code>not_found</code> before the download has a path. From a page it is{" "}
          <code>revealInFileManager</code> with its rules (the <code>shell</code> capability with
          {" "}
          <code>reveal</code>{" "}
          on; a file in the app&apos;s folders, or the picked file it was saved to), so a file saved
          through <code>saveAs()</code> or into a picked folder is <code>forbidden</code> there.
          {" "}
          <code>desktop.ts</code>&apos;s reveals any path.
        </li>
        <li>
          <strong>The permission handler</strong> gets{" "}
          <code>{`{ id, origin, permissions, frame? }`}</code> (<code>frame</code>:{" "}
          <code>{`{ isMain, origin? }`}</code>{" "}
          where the engine says which frame asked) and allows with <code>true</code>{" "}
          (or a promise of it). Anything else, a throw, a rejection or no answer within 5 minutes
          refuses; with no handler set (the default, or{" "}
          <code>null</code>) every request is refused at once. The raw{" "}
          <code>permission-request</code> event fires either way, and with{" "}
          <code>state: "cancelled"</code>{" "}
          when a request goes away unanswered (the page navigated, the engine withdrew it): an
          answer that comes later is dropped. An allowed camera, microphone or screen capture still
          needs the OS&apos;s own consent for the app (on macOS its camera / microphone prompt and
          usage strings).
        </li>
        <li>
          <strong>Per engine.</strong> <code>pause()</code> / <code>resume()</code>{" "}
          work on CEF and WebView2 only (<code>downloadPause</code>). WKWebView (macOS) raises only
          camera and microphone requests. WebKitGTK (Linux) never says which frame asked, and its
          download events need WebKitGTK 2.40 or later. CEF (Chromium) remembers an allowed or
          refused prompted permission per origin in the view&apos;s partition (camera, microphone
          and screen are asked every time), and starts receiving a waiting download into a temporary
          file of its own before the app answers. WebView2 never raises a request for screen
          capture: it stays refused.
        </li>
      </ul>
      <h4 id="desktop-web-views-popups">Popups, tabs and browsing data</h4>
      <p>
        With <code>allowPopups: "window"</code>{" "}
        a popup the view&apos;s page opens on a user gesture (a sign-in window, a payment sheet)
        opens in a window of its own, with a web view of its own, and the opener&apos;s{" "}
        <code>new-window</code> hands it over: <code>disposition: "popup-window"</code>,{" "}
        <code>webView</code> (its handle: the same calls and events as any view, its{" "}
        <code>openerId</code> the opener&apos;s id), <code>webViewId</code> and{" "}
        <code>windowId</code>{" "}
        (the runtime&apos;s id for the popup&apos;s window, which is not one of the app&apos;s
        windows: <code>getWindows()</code>{" "}
        doesn&apos;t list it). The popup shares the opener&apos;s options, its partition included
        (the same cookies and storage), and where the engine keeps it the page&apos;s{" "}
        <code>window.opener</code>. Its page&apos;s <code>window.close()</code> closes it: its{" "}
        <code>closed</code> carries <code>{`{ openerId }`}</code>{" "}
        and ends only the popup. A popup handed over while nothing listens to{" "}
        <code>new-window</code>{" "}
        is closed at once. A popup with no user gesture, or past 16 open at once, is not opened: it
        fires <code>new-window</code> with <code>"popup"</code> / <code>"tab"</code> as under{" "}
        <code>"deny"</code>. It needs a runtime and engine that report{" "}
        <code>webViewCapabilities().popupWindows</code>; elsewhere the create rejects{" "}
        <code>unsupported</code>. Popups don&apos;t count against{" "}
        <code>desktop.webViews.limit</code>; the page&apos;s popups close with the opener&apos;s
        window, <code>desktop.ts</code>&apos;s stay open until closed.
      </p>
      <Code lang="ts">
        {`const view = await createWebView({ url: "https://mail.example", bounds, allowPopups: "window" });
view.on("new-window", (e) => {
  if (e.disposition === "popup-window") {
    e.webView.on("closed", ({ openerId }) => console.log("popup of", openerId, "closed"));
  } else if (e.disposition === "background-tab" || e.disposition === "foreground-tab") {
    openTab(e.url, { focus: e.disposition === "foreground-tab" }); // the app's own tab strip
  }
});`}
      </Code>
      <ul>
        <li>
          <strong>Tabs.</strong>{" "}
          A link opened with Cmd (macOS) / Ctrl (Windows, Linux) held, or with the middle button,
          never loads in the view, whatever <code>allowPopups</code> says: it fires{" "}
          <code>new-window</code> with <code>"background-tab"</code>, or{" "}
          <code>"foreground-tab"</code>{" "}
          with Shift held too, and the app opens the URL where it likes.
        </li>
        <li>
          <strong>Clearing browsing data.</strong>{" "}
          <code>clearBrowsingData({`{ partition?, kinds?, since? }`})</code> from{" "}
          <code>denext/desktop/window</code> (or <code>win.clearBrowsingData(…)</code> on a{" "}
          <code>desktop.ts</code>{" "}
          window handle) clears a partition&apos;s data whether or not a view of it is open:{" "}
          <code>kinds</code> is <code>"all"</code> (default) or a list of <code>"cookies"</code>,
          {" "}
          <code>"cache"</code>, <code>"storage"</code>, <code>"serviceWorkers"</code>,{" "}
          <code>"history"</code> and <code>"passwords"</code>; <code>since</code> (a{" "}
          <code>Date</code>{" "}
          or epoch milliseconds) clears only what changed from then on. The partition&apos;s views
          keep their pages and history (a reload sees the cleared state); the app&apos;s own storage
          is never touched. It resolves{" "}
          <code>{`{ unsupported, reason? }`}</code>: the kinds this engine could not clear, left as
          they were. It needs{" "}
          <code>webViewCapabilities().clearBrowsingData</code>; elsewhere it rejects{" "}
          <code>unsupported</code>.
        </li>
      </ul>
      <Code lang="ts">
        {`const { unsupported } = await clearBrowsingData({ partition: "mail", kinds: ["cookies", "storage"] });
if (unsupported.length > 0) console.warn("left as they were:", unsupported);`}
      </Code>
      <h4 id="desktop-web-views-content-blocking">Content blocking</h4>
      <p>
        An app can block ads, trackers or anything else in its web views with rule lists in
        Safari&apos;s content-blocker JSON format,{" "}
        <code>{`[{ "trigger": { "url-filter": … }, "action": { "type": "block" } }]`}</code>. A list
        is compiled once and installed under an identifier, then applied to one view or to every
        view of a partition; each view can exempt the sites the user trusts. From{" "}
        <code>denext/desktop/window</code>:
      </p>
      <ul>
        <li>
          <code>compileContentRules(identifier, json)</code>{" "}
          compiles and installs a list (at most 150,000 rules, 64 lists), replacing the list of that
          name: the views and partitions using it switch to the new one. It resolves{" "}
          <code>{`{ unenforced }`}</code>, the actions the list uses that this engine does not
          enforce (those rules are kept but do nothing here). A refused list rejects{" "}
          <code>validation</code>, with <code>data.ruleIndex</code>{" "}
          when one rule is at fault. Every engine checks a list the same way first:{" "}
          <code>load-context</code>, <code>if-frame-url</code>, <code>request-method</code>,{" "}
          <code>notify</code>, <code>redirect</code> and unknown fields are refused, never ignored.
          {" "}
          <code>removeContentRules(identifier)</code> removes one everywhere.
        </li>
        <li>
          <code>setContentRules(webView, identifiers | null)</code>{" "}
          sets the lists a view applies, in order, instead of its partition&apos;s (<code>[]</code>:
          none; <code>null</code>: its partition&apos;s again);{" "}
          <code>setPartitionContentRules(partition, identifiers)</code>{" "}
          sets a partition&apos;s, for its views now and later (<code>"webview:default"</code>{" "}
          for the default). A popup starts with its opener&apos;s lists. The views&apos; next
          requests see a change; a page already loaded keeps what it has until it reloads.
        </li>
        <li>
          <code>allowContentRulesSite(webView, hosts)</code>{" "}
          (one host or a list, replacing the view&apos;s earlier list) turns the view&apos;s lists
          off on pages whose top-level host is one of them or a subdomain of one, from its next
          navigation. <code>contentBlockedCount(webView)</code>{" "}
          is how many requests the view&apos;s lists blocked since its last top-level navigation
          (the number on a shield badge), <code>null</code> where the engine can&apos;t count.{" "}
          <code>contentRuleActions()</code> lists the actions this engine enforces.
        </li>
        <li>
          A <code>webView</code>{" "}
          is a handle or its id. A page applies lists only to the views it made (another is{" "}
          <code>closed</code>). In <code>desktop.ts</code>{" "}
          the same calls are on any window handle (<code>win.compileContentRules(…)</code>, also an
          extension&apos;s <code>host.openWindow(…)</code>{" "}
          handle) and reach any of the app&apos;s views; there <code>contentBlockedCount</code> and
          {" "}
          <code>contentRuleActions</code>{" "}
          answer synchronously. A page sends a list over the bridge (at most 4 MiB, else{" "}
          <code>too_large</code>): compile a large list in <code>desktop.ts</code>.
        </li>
        <li>
          It needs <code>webViewCapabilities().contentBlocking</code> (and{" "}
          <code>contentBlockedCount</code> for the count). Elsewhere every call rejects{" "}
          <code>unsupported</code>, a count is <code>null</code> and the actions are empty.
        </li>
      </ul>
      <Code lang="ts">
        {`import { allowContentRulesSite, compileContentRules, contentBlockedCount, setPartitionContentRules,
  webViewCapabilities } from "denext/desktop/window";

if ((await webViewCapabilities()).contentBlocking) {
  const rules = [{ trigger: { "url-filter": "^https?://ads\\\\.example/" }, action: { type: "block" } }];
  await compileContentRules("ads", JSON.stringify(rules));
  await setPartitionContentRules("browser", ["ads"]); // every view of the "browser" partition
  await allowContentRulesSite(view, "news.example"); // the user trusts this site
  badge.textContent = String((await contentBlockedCount(view)) ?? "");
}`}
      </Code>
      <table class="table">
        <thead>
          <tr>
            <th>Engine</th>
            <th>How lists are enforced</th>
            <th>Not enforced</th>
            <th>
              <code>contentBlockedCount</code>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>WKWebView (macOS)</td>
            <td>WebKit&apos;s own content rule lists</td>
            <td>—</td>
            <td>
              <code>null</code> (WebKit blocks inside the engine)
            </td>
          </tr>
          <tr>
            <td>WebKitGTK (Linux)</td>
            <td>WebKit&apos;s own content filters</td>
            <td>—</td>
            <td>
              <code>null</code> (WebKit blocks inside the engine)
            </td>
          </tr>
          <tr>
            <td>WebView2 (Windows)</td>
            <td>The runtime&apos;s matcher over the view&apos;s requests</td>
            <td>
              <code>"block-cookies"</code>
            </td>
            <td>counted</td>
          </tr>
          <tr>
            <td>CEF</td>
            <td>The runtime&apos;s matcher over the view&apos;s requests</td>
            <td>
              see <code>contentRuleActions()</code>
            </td>
            <td>counted</td>
          </tr>
        </tbody>
      </table>
      <h4 id="desktop-web-views-stacking">How web views stack and overlap</h4>
      <ul>
        <li>
          <strong>Native above HTML.</strong>{" "}
          A web view is a native view on top of the window&apos;s page: no z-index, transform or
          {" "}
          <code>&lt;dialog&gt;</code>{" "}
          can put HTML over it. Where the page&apos;s menus, dialogs, popovers or toasts may overlap
          a view, use the snapshot pattern below.
        </li>
        <li>
          <strong>Order among views.</strong>{" "}
          A new view starts on top of the window&apos;s other views. <code>raise()</code> /{" "}
          <code>lower()</code> move one to the top or bottom (still above the page), and{" "}
          <code>setZOrder(n)</code>{" "}
          sets an integer order: higher is above, and views with the same order keep their creation
          order (newer above). <code>state().zOrder</code> reads it back.
        </li>
        <li>
          <strong>It covers only its box.</strong> A view covers exactly the bounds it was given.
          {" "}
          <code>attachWebView</code>{" "}
          gives it the element&apos;s visible part, cut to the viewport and to the scroll containers
          around the element, so a tile half-scrolled out of a list never draws over the list&apos;s
          header. A native view can&apos;t be cropped, only resized: the partly visible view&apos;s
          page lays out at the smaller size rather than being cut off. With{" "}
          <code>clip: false</code>, or bounds you set yourself, the view covers the whole rectangle,
          including whatever lies outside a scroll container.
        </li>
      </ul>
      <p>The snapshot pattern, for an HTML overlay that must appear over a view:</p>
      <ol>
        <li>
          <code>const shot = await view.capture({`{ format: "jpeg", scale: 1 }`})</code> — a{" "}
          <code>Blob</code> at one output pixel per CSS pixel (small and quick; leave{" "}
          <code>scale</code> out for device pixels).
        </li>
        <li>
          Show it in an <code>&lt;img&gt;</code>{" "}
          (<code>URL.createObjectURL(shot)</code>) placed exactly over the view&apos;s placeholder
          element.
        </li>
        <li>
          <code>await view.setVisible(false)</code>{" "}
          — the page, the image and the overlay are now plain HTML, layered as usual.
        </li>
        <li>
          When the overlay closes:{" "}
          <code>await view.setVisible(true)</code>, then remove the image and{" "}
          <code>URL.revokeObjectURL</code> it. A tile drag or resize can use the same swap. (With
          {" "}
          <code>attachWebView</code>{" "}
          attached, detach first or it will show the view again on the next change; attach again
          after.)
        </li>
      </ol>
      <Code lang="ts">
        {`import type { WebViewHandle } from "denext/desktop/window";

async function withOverlay(view: WebViewHandle, tile: HTMLElement, open: () => Promise<void>) {
  const shot = await view.capture({ format: "jpeg", scale: 1 });
  const img = Object.assign(document.createElement("img"), { src: URL.createObjectURL(shot) });
  img.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
  tile.append(img);
  await view.setVisible(false);
  try {
    await open(); // the menu / dialog, drawn over the image
  } finally {
    await view.setVisible(true);
    img.remove();
    URL.revokeObjectURL(img.src);
  }
}`}
      </Code>
      <h4 id="desktop-web-views-features">Zoom, find, DevTools, context menu, print, clipboard</h4>
      <ul>
        <li>
          <strong>Zoom.</strong> <code>setZoom(factor)</code> (0.25 to 5; 1 is 100%) and{" "}
          <code>getZoom()</code>.
        </li>
        <li>
          <strong>Find.</strong> <code>find(text, {`{ forward, matchCase }`})</code>{" "}
          highlights matches; calling it again with the same text moves to the next match (forward
          by default). Each step fires <code>find-result</code>{" "}
          <code>{`{ matches, activeMatch }`}</code> (1-based, 0 for none) for a "2 of 7" label.{" "}
          <code>stopFind()</code> clears it.
        </li>
        <li>
          <strong>DevTools.</strong> <code>openDevTools()</code>{" "}
          opens the engine&apos;s inspector for the view, only where the app&apos;s own DevTools are
          on: <code>denext desktop dev</code>, or{" "}
          <code>desktop.inspectable: true</code>. Elsewhere it rejects <code>not_allowed</code>{" "}
          (denext checks, and the runtime refuses too).
        </li>
        <li>
          <strong>Context menu.</strong> <code>contextMenu: "native"</code>{" "}
          (default) shows the engine&apos;s own menu; <code>"app"</code>{" "}
          suppresses it so the page can draw its own. Either way <code>context-menu</code>{" "}
          fires with{" "}
          <code>{`{ x, y, linkUrl?, imageUrl?, selectionText?, isEditable, mediaType? }`}</code>
          {" "}
          (<code>x</code> / <code>y</code>{" "}
          in CSS pixels from the view&apos;s top-left). A page-drawn menu is HTML, so it sits under
          the view: show it with the snapshot pattern, or as a native menu (<code>
            showContextMenu
          </code>{" "}
          from <code>denext/mobile</code>).
        </li>
        <li>
          <strong>Print.</strong> <code>print()</code>{" "}
          opens the OS print dialog for the view&apos;s page.
        </li>
        <li>
          <strong>Clipboard.</strong> With{" "}
          <code>{`permissions: { prompts, clipboardRead, clipboardWrite }`}</code>{" "}
          the site may write the clipboard on a user gesture (<code>clipboardWrite</code>, default
          {" "}
          <code>true</code>) and read it only with <code>clipboardRead: true</code> (default{" "}
          <code>false</code>); <code>prompts</code> is the string form&apos;s <code>"deny"</code> /
          {" "}
          <code>"ask"</code>.
        </li>
      </ul>
      <h4 id="desktop-web-views-keys">Keys and focus</h4>
      <ul>
        <li>
          <strong>Menu accelerators come first.</strong>{" "}
          While a view has the keyboard, a key that matches an accelerator of the app&apos;s menu
          (the application menu, the window&apos;s menu, the Window menu&apos;s items such as
          Cmd/Ctrl+W or Cmd/Ctrl+N) goes to the menu before the view&apos;s page, as in a browser:
          the item fires and the page never sees the key. <code>webViewCapabilities()</code>{" "}
          reports it as <code>menuAccelerators</code>; where it is <code>false</code>{" "}
          the view&apos;s page gets those keys. A <code>forwardKeys</code> entry with{" "}
          <code>beforeMenu: true</code> is the exception (below).
        </li>
        <li>
          <strong>
            <code>forwardKeys</code>
          </strong>{" "}
          — accelerators the view hands back to the app instead of its page (<code>
            forwardKeys: ["CmdOrCtrl+1", "Meta+Shift+L"]
          </code>, the syntax <code>registerShortcut</code> takes; at most 64), each arriving as
          {" "}
          <code>keydown</code> with <code>forwarded: true</code>. <code>setForwardKeys(keys)</code>
          {" "}
          replaces the list (<code>[]</code>{" "}
          forwards none). Menu accelerators win over them, unless the entry is{" "}
          <code>{`{ accelerator: "CmdOrCtrl+W", beforeMenu: true }`}</code> (or the string{" "}
          <code>"!CmdOrCtrl+W"</code>): while this view has the keyboard, that key is forwarded and
          the menu item does not fire; with the view unfocused the item works as always. Use it for
          a key the app means differently while the view has the keyboard (closing the view&apos;s
          tab rather than the window). Capability <code>forwardKeys</code>{" "}
          (without it the option is ignored and <code>setForwardKeys</code> rejects{" "}
          <code>unsupported</code>); a <code>beforeMenu</code> entry needs{" "}
          <code>forwardKeysBeforeMenu</code>, else the create or <code>setForwardKeys</code> rejects
          {" "}
          <code>unsupported</code>.
        </li>
        <li>
          <strong>Key releases.</strong> Where <code>keyUp</code>{" "}
          is reported, releasing a forwarded key fires <code>keyup</code>{" "}
          (<code>type: "keyup"</code>, <code>forwarded: true</code>), matched by its{" "}
          <code>code</code>{" "}
          whatever modifiers are down by then, and the view&apos;s page never sees it; a key held
          down repeats as <code>keydown</code> with{" "}
          <code>repeat: true</code>. A forwarded key still held when the view loses the keyboard (a
          click elsewhere, <code>blur()</code>, hiding it, the app deactivated) gets its{" "}
          <code>keyup</code>{" "}
          then, so a hold-to-talk key always ends. Releases of keys that were not forwarded stay the
          page&apos;s. Every key event carries <code>type</code> (<code>"keydown"</code> /{" "}
          <code>"keyup"</code>).
        </li>
        <li>
          <strong>Media controls, Picture-in-Picture, and OS Now Playing.</strong>{" "}
          <code>view.setMuted(muted)</code>, <code>view.isMuted()</code>,{" "}
          <code>view.togglePictureInPicture()</code>, <code>view.mediaState()</code>, and the{" "}
          <code>media-state</code> event (<code>playing</code>, <code>audible</code>,{" "}
          <code>muted</code>, <code>pip</code>, <code>title</code>, <code>artist</code>,{" "}
          <code>artwork</code>) expose per-view audio and PiP state across WKWebView (with{" "}
          <code>MPNowPlayingInfoCenter</code> / <code>MPRemoteCommandCenter</code>{" "}
          hardware media keys), WebView2, WebKitGTK, and CEF. Feature-detect via{" "}
          <code>webViewCapabilities().pictureInPicture</code>, <code>mediaControls</code>, and{" "}
          <code>mediaSession</code>.
        </li>
        <li>
          <strong>Local token-gated CDP server and Chrome DevTools.</strong> Opt in via{" "}
          <code>desktop.webViews.allowCdp: true</code>{" "}
          (off by default, and unconditionally refused on <code>ephemeral:</code>{" "}
          / private partitions). Call <code>view.enableCdp()</code>{" "}
          to start a loopback-only (<code>127.0.0.1</code>) HTTP + WebSocket CDP server gated by a
          256-bit random token checked in constant time, returning <code>wsUrl</code>,{" "}
          <code>httpUrl</code>, <code>devtoolsUrl</code>, <code>token</code>,{" "}
          <code>native</code>, and <code>unsupportedDomains</code>.{" "}
          <code>view.openDevTools({'{ mode: "cdp" }'})</code>{" "}
          opens the bundled DevTools UI pointed at that session; <code>view.disableCdp()</code>{" "}
          tears it down. WebView2 and CEF bridge native CDP directly (<code>cdpNative: true</code>).
          On WebKit (WKWebView and WebKitGTK), the Rust CDP bridge implements <code>Browser</code>,
          {" "}
          <code>Target</code>, <code>Page</code>, <code>Runtime</code>, <code>Console</code>,{" "}
          <code>Log</code>, <code>DOM</code>, <code>CSS</code>, <code>Network</code>,{" "}
          <code>Input</code>, and <code>Overlay</code>, and returns JSON-RPC <code>-32601</code>
          {" "}
          for WebKit-unsupported domains (<code>Debugger</code>, <code>HeapProfiler</code>,{" "}
          <code>Performance</code>, <code>Profiler</code>, <code>Lighthouse</code>,{" "}
          <code>Tracing</code>, <code>Memory</code>, <code>Audits</code>).
        </li>
        <li>
          <strong>Browser extensions (per partition).</strong> Where{" "}
          <code>webViewCapabilities().extensions</code> is <code>true</code> (macOS 15.4+{" "}
          <code>WKWebExtensionController</code> and Windows WebView2{" "}
          <code>ICoreWebView2Profile7</code>; <code>false</code> on Linux), call{" "}
          <code>loadWebViewExtension(partition, path)</code>,{" "}
          <code>listWebViewExtensions(partition)</code>,{" "}
          <code>setWebViewExtensionEnabled(partition, id, enabled)</code>,{" "}
          <code>removeWebViewExtension(partition, id)</code>,{" "}
          <code>openWebViewExtensionPopup(partition, id, viewId)</code>, and{" "}
          <code>respondWebViewExtensionPermission(requestId, allow)</code>, and subscribe to{" "}
          <code>extension-event</code> for action badge/icon updates and permission prompts.
        </li>
        <li>
          <strong>
            Tab suspension, CPU %, full-page/clipped capture, cookies &amp; Now Playing.
          </strong>{" "}
          Call <code>view.setSuspended(true)</code> / <code>view.isSuspended()</code> (capability
          {" "}
          <code>suspend</code>) to sleep background tabs while preserving scroll/form state; read
          {" "}
          <code>cpuPercent</code> from <code>view.processInfo()</code>; pass{" "}
          <code>{`{ fullPage: true }`}</code> or <code>{`{ clip: { x, y, width, height } }`}</code>
          {" "}
          to <code>view.capture()</code> (capabilities <code>captureFullPage</code> /{" "}
          <code>captureClip</code>); inspect and delete individual cookies including{" "}
          <code>HttpOnly</code> via <code>listWebViewCookies(partition?, domain?)</code> and{" "}
          <code>deleteWebViewCookie(partition, {`{ name, domain, path? }`})</code> (capability{" "}
          <code>cookies</code>); drive OS Now Playing metadata &amp; media keys via{" "}
          <code>view.setNowPlaying(metadata | null)</code> and the <code>media-command</code>{" "}
          event; and pass <code>isolatedProcess: true</code> to <code>createWebView()</code>{" "}
          (capability <code>isolatedProcess</code>) for strict per-tab process isolation.
        </li>
        <li>
          <strong>
            Background media autoplay gating, playback suspension &amp; native background color.
          </strong>{" "}
          Pass{" "}
          <code>
            autoplayPolicy: &quot;user-gesture&quot; | &quot;no-audio&quot; | &quot;allow&quot;
          </code>{" "}
          (default <code>&quot;allow&quot;</code>; capability <code>autoplayPolicy</code>) to{" "}
          <code>createWebView()</code>{" "}
          to pre-load restored background tabs without multiple media tabs autoplaying audio on top
          of each other (mapped to macOS WKWebView{" "}
          <code>mediaTypesRequiringUserActionForPlayback</code>, Windows WebView2{" "}
          <code>--autoplay-policy=document-user-gesture-required</code>, Linux WebKitGTK{" "}
          <code>WebKitWebsitePolicies</code>, and CEF). Call{" "}
          <code>view.pauseAllMediaPlayback()</code> or{" "}
          <code>view.setMediaPlaybackSuspended(true | false)</code> (capability{" "}
          <code>mediaPlaybackSuspension</code>, macOS 12+ WKWebView) to silence a pre-warmed view
          while hidden and resume cleanly when foregrounded. Pass <code>backgroundColor</code>{" "}
          (<code>&quot;#rgb&quot;</code>, <code>&quot;#rrggbb&quot;</code>,{" "}
          <code>&quot;#rrggbbaa&quot;</code>, or <code>&quot;transparent&quot;</code>; capability
          {" "}
          <code>backgroundColor</code>) to paint the native blank canvas before first paint and
          between cross-document navigations (WKWebView <code>underPageBackgroundColor</code> /{" "}
          <code>drawsBackground</code>, WebView2 <code>put_DefaultBackgroundColor</code>, WebKitGTK
          {" "}
          <code>webkit_web_view_set_background_color</code>, and CEF{" "}
          <code>CefBrowserSettings.background_color</code>), eliminating dark-mode white flashes.
        </li>
        <li>
          <strong>Giving the keyboard back.</strong> <code>view.blur()</code> (capability{" "}
          <code>blur</code>) moves the keyboard from the view to the app&apos;s page if the view has
          it, without activating the app or raising or reordering a window (
          <code>focusWindow()</code>, by contrast, activates the app). <code>focus-change</code>
          {" "}
          fires with{" "}
          <code>{`{ focused: false, reason: "blur" }`}</code>. Hiding a view that has the keyboard
          (<code>setVisible(false)</code>, or <code>attachWebView</code>{" "}
          hiding it) does the same with <code>reason: "hidden"</code>{" "}
          — the keyboard goes to the app&apos;s page, never nowhere. A change denext didn&apos;t
          make (a click, Tab, the window deactivated) has no <code>reason</code>.
        </li>
        <li>
          <strong>Unhandled keys.</strong> Where the engine can tell (<code>unhandledKeys</code>
          {" "}
          — CEF and WKWebView can; WebView2 cannot), a keydown the view&apos;s page did not handle
          (not prevented, not typed into a field) arrives after the page had it, as{" "}
          <code>keydown</code> with <code>forwarded: false</code>{" "}
          — the place for the app&apos;s own shortcuts that should work inside the view too. The
          {" "}
          <code>key</code> / <code>code</code> values and the modifier flags are the DOM{" "}
          <code>KeyboardEvent</code>&apos;s.
        </li>
        <li>
          <strong>Focus before the click.</strong>{" "}
          A mouse-down in a view that doesn&apos;t have the keyboard fires <code>focus-change</code>
          {" "}
          <code>{`{ focused: true }`}</code>{" "}
          before the click reaches the view&apos;s page, and the click still arrives (no lost first
          click), so the app can move its own focus ring first. Leaving the view (a click on the
          page, Tab past its end) fires <code>{`{ focused: false }`}</code>.
        </li>
      </ul>
      <Code lang="ts">
        {`// Hold-to-talk while the view has the keyboard, and the app's own Cmd/Ctrl+W.
const view = await createWebView({
  url: "https://chat.example",
  bounds: { x: 0, y: 0, width: 0, height: 0 },
  forwardKeys: ["F13", { accelerator: "CmdOrCtrl+W", beforeMenu: true }],
});
view.on("keydown", (e) => {
  if (e.code === "F13" && !e.repeat) startTalking();
  if (e.code === "KeyW" && e.forwarded) closeChatTab();
});
view.on("keyup", (e) => e.code === "F13" && stopTalking());
view.on("focus-change", ({ focused, reason }) => {
  if (!focused && reason) composer.focus(); // "blur" / "hidden": the page has the keyboard
});
escapeButton.onclick = () => view.blur(); // back to the app, nothing activated`}
      </Code>
      <Code lang="ts">
        {`const view = await createWebView({
  url: "https://docs.example",
  bounds: { x: 0, y: 0, width: 0, height: 0 },
  forwardKeys: ["CmdOrCtrl+1", "CmdOrCtrl+2"], // tab switching stays the app's
});
view.on("keydown", (e) => {
  if (e.forwarded) switchToTab(Number(e.key));
  else if (e.key === "Escape") closeTile(); // unhandled by the view's page
});
view.on("focus-change", ({ focused }) => tile.classList.toggle("focused", focused));`}
      </Code>
      <Code lang="ts">
        {`export default {
  desktop: {
    webViews: {
      limit: 4, // per window (default 8, at most 32)
      allowedOrigins: ["https://docs.example", "https://status.example"],
    },
  },
};`}
      </Code>
      <Code lang="ts">
        {`// Pre-warm a restored background tab in dark mode without audio autoplay or white flash.
const caps = await webViewCapabilities();
const bgTab = await createWebView({
  url: "https://video.example/watch",
  bounds: { x: 0, y: 0, width: 1200, height: 800 },
  visible: false,
  autoplayPolicy: caps.autoplayPolicy ? "user-gesture" : undefined,
  backgroundColor: caps.backgroundColor ? "#0d1015" : undefined,
});
if (caps.mediaPlaybackSuspension) {
  await bgTab.setMediaPlaybackSuspended(true);
  // Later, when the user activates the tab:
  await bgTab.setVisible(true);
  await bgTab.setMediaPlaybackSuspended(false);
}`}
      </Code>
      <Code lang="ts">
        {`// desktop.ts: a view the backend owns
const app = await runDesktop({ /* … */ });
const view = await app.windows.get("main")!.createWebView({
  url: "https://status.example",
  bounds: { x: 0, y: 48, width: 400, height: 300 },
});
view.on("load", ({ state }) => console.log("status page", state));
const png = await view.capture(); // a Blob`}
      </Code>

      <h2 id="desktop-notifications">Notifications and menus</h2>
      <p>
        With <code>denext desktop add notifications</code> and denext&apos;s pinned runtime,{" "}
        <code>denext/mobile</code>&apos;s local notifications are the OS&apos;s own (macOS{" "}
        <code>UNUserNotificationCenter</code>, Windows toasts, Linux{" "}
        <code>org.freedesktop.Notifications</code>): <code>scheduleNotification</code>{" "}
        shows one now or at its trigger&apos;s time, every trigger kind included;{" "}
        <code>cancelNotification</code> and <code>pendingNotifications</code> work on them;{" "}
        <code>setNotificationCategories</code>{" "}
        gives a notification its action buttons; and a click, on the notification or a button,
        reaches <code>onLocalNotificationTapped</code> with the same <code>data.path</code> /{" "}
        <code>data.url</code>{" "}
        routing as on a phone, including the click that launched the app (macOS, Windows, and Linux
        from a <code>.deb</code> / <code>.rpm</code>).{" "}
        <code>requestPermission("notifications")</code> and <code>requestPushPermission()</code>
        {" "}
        report the OS setting (a refusal reads{" "}
        <code>blocked</code>: the OS does not ask twice). A request settles within 30 s: when the OS
        has not answered by then (an ad-hoc signed app on some macOS machines), it answers with the
        state known so far, and a later OS answer is what the next call reads; requests made while
        one is open share its single OS prompt.
      </p>
      <Code lang="ts">
        {`import { onLocalNotificationTapped, requestPermission, scheduleNotification,
  setNotificationCategories } from "denext/mobile";

await setNotificationCategories([{ id: "review", actions: [{ id: "open", title: "Open" }] }]);
if ((await requestPermission("notifications")) === "granted") {
  await scheduleNotification({
    title: "Stand-up",
    body: "In 10 minutes",
    trigger: { type: "weekly", weekday: 2, hour: 9, minute: 50 },
    categoryId: "review",
    data: { path: "/standup" }, // a click opens /standup
  });
}
onLocalNotificationTapped(({ actionId }) => console.log(actionId)); // "tap" or "open"`}
      </Code>
      <ul>
        <li>
          A repeating notification is scheduled for its next 16 occurrences, and the app tops the
          series up whenever it runs (at launch, and as occurrences fire). An app that is not opened
          for longer than those 16 occurrences stops showing it until it runs again.
        </li>
        <li>
          On Linux, an app installed from its <code>.deb</code> / <code>.rpm</code>{" "}
          posts through the xdg-desktop-portal: a click on a notification after the app quit starts
          it (and reaches <code>onLocalNotificationTapped</code>{" "}
          as the launch), and a systemd user timer posts a scheduled notification while the app is
          closed. An AppImage or a tarball, or a session without xdg-desktop-portal 1.19+ or a
          systemd user manager, keeps the old behaviour: the app delivers a scheduled notification
          while it runs, one whose time passed while it was closed shows at the next launch, and a
          click after quit does not start it. The <code>notifications</code> capability reports{" "}
          <code>coldStart</code> / <code>schedulePersists</code>{" "}
          with the runtime&apos;s reasons, and <code>denext desktop doctor</code>{" "}
          checks the session. The systemd timers end with the user&apos;s systemd manager (a reboot,
          a logout without lingering) until the app runs again, which re-creates them. On the portal
          path the portal reports no dismissals, so a web <code>Notification</code>&apos;s{" "}
          <code>onclose</code> never fires there.
        </li>
        <li>
          Treat a click&apos;s <code>data</code>{" "}
          (and its action) as untrusted: on Linux the click reaches the app as a D-Bus call on its
          name, and on Windows as a toast activation. The runtime signs what it posts with a
          per-install key (<code>&lt;app data dir&gt;/laufey-notification-key</code>) and drops a
          click that doesn&apos;t carry its MAC, so a click it never posted is ignored, but any
          process of the same user can read that key and send one with any{" "}
          <code>data</code>. Validate it before acting on it (the default <code>data.path</code> /
          {" "}
          <code>data.url</code> navigation already applies the deep-link acceptance rules).
        </li>
        <li>
          Sizes are capped in UTF-8 bytes: a notification&apos;s <code>data</code>{" "}
          (with denext&apos;s own fields) at 4 KiB, an action id at 1 KiB and its tag at 256 bytes.
          The runtime drops a click over those limits, so <code>scheduleNotification</code> and{" "}
          <code>setNotificationCategories</code> reject larger ones with <code>validation</code>.
        </li>
        <li>
          macOS asks the user once (from an app bundle; an unbundled process has no notifications),
          and a refusal can be changed only in System Settings. A notification stores at most 4 KiB
          of <code>data</code> (JSON).
        </li>
        <li>
          <code>deliveredNotifications()</code> / <code>removeDeliveredNotifications()</code>{" "}
          (<a href="/docs/mobile#delivered-notifications">delivered notifications</a>): on macOS and
          Windows they read and clear the OS&apos;s own notification centre (denext&apos;s runtime:
          {" "}
          <code>UNUserNotificationCenter</code>, Windows&apos; toast history), so one the user
          dismissed is gone from the list and one from an earlier run is listed. They cover the
          notifications the app scheduled through denext (a web <code>Notification</code>{" "}
          is not listed). On Linux the notification servers keep no list for apps, so denext lists
          the notifications it posted during this run whose time has come and that were not removed
          through denext (the newest 200): one the user dismissed is still listed there, one from an
          earlier run is not. Removing a repeating notification&apos;s delivered occurrences leaves
          its pending ones scheduled. <code>threadId</code>{" "}
          groups only for these two calls; the OS does not group them.
        </li>
      </ul>
      <p id="desktop-notification-click">
        The backend hears the clicks too. <code>runDesktop({"{ onNotificationClick }"})</code>,{" "}
        <code>app.onNotificationClick(fn)</code> on what <code>runDesktop()</code>{" "}
        resolves with, and an extension&apos;s <code>host.onNotificationClick(fn)</code>{" "}
        (each but the first returns the unsubscribe) are called for every click the runtime reports
        on one of the app&apos;s notifications, whatever posted it:{" "}
        <code>scheduleNotification</code> or a page&apos;s <code>new Notification(…)</code>{" "}
        (the page still gets those clicks as above) and, which nothing else hears, a notification
        the backend posted itself through <code>Deno.desktop.notifications</code>. Each gets{" "}
        <code>{"{ tag, action, data, launch }"}</code>: the notification&apos;s tag, the action
        button (<code>null</code> for the notification itself), the <code>data</code>{" "}
        it was posted with and whether it is the click that launched the app. The launch click
        reaches every hook, on a microtask after it subscribes, however late, ahead of any later
        click. A throw or a rejection is logged. As with the page&apos;s clicks, treat{" "}
        <code>data</code>{" "}
        as untrusted. Without denext&apos;s pinned runtime (and in a sidecar&apos;s child) none of
        these is ever called.
      </p>
      <p id="desktop-backend-notify">
        The backend posts its own with <code>app.notify(options)</code> on what{" "}
        <code>runDesktop()</code> resolves with, or an extension&apos;s{" "}
        <code>host.notify(options)</code>, through the same path a page&apos;s{" "}
        <code>Notification</code> takes (the runtime&apos;s notifications, or the Deno{" "}
        <code>Notification</code> where the runtime cannot schedule), so the{" "}
        <code>notifications</code> capability must be on, as for the page. The options are{" "}
        <code>title</code>, and optionally <code>body</code>, <code>tag</code>{" "}
        (another with the same tag replaces it; default a fresh <code>app-&lt;uuid&gt;</code>; never
        {" "}
        <code>denext-…</code>, denext&apos;s own tags), JSON <code>data</code>{" "}
        (at most 4 KiB, no top-level <code>denext</code> key), <code>actions</code>{" "}
        (<code>{"{ id, title }"}</code> buttons) and <code>silent</code>. It resolves{" "}
        <code>{"{ tag, close() }"}</code>, and its clicks reach the hooks above with that tag and
        data, never a page. It rejects with a <code>DesktopCapError</code>: <code>not_enabled</code>
        {" "}
        while the capability is off, <code>unsupported</code>{" "}
        where the Deno Desktop runtime has no native notifications (and in a sidecar&apos;s child),
        {" "}
        <code>validation</code> for bad options.
      </p>
      <Code lang="ts">
        {`const app = await runDesktop({
  ...(await resolveDesktopCapabilities(config, { base: import.meta.url })),
  onNotificationClick: ({ tag, action, launch }) => {
    if (tag === "sync-failed" && action === "retry") void retrySync();
  },
});
// Elsewhere in the backend, a notification only it knows about:
await app.notify({
  title: "Sync failed",
  tag: "sync-failed",
  actions: [{ id: "retry", title: "Retry" }],
});`}
      </Code>
      <h3 id="desktop-web-notification">The web Notification API</h3>
      <p>
        A webview has no working <code>Notification</code>{" "}
        (WKWebView has none at all), so code written for a browser or Electron would show nothing.
        With the <code>notifications</code> capability on, denext&apos;s pinned runtime injects a
        {" "}
        <code>Notification</code>{" "}
        into every top-level page, before the page&apos;s own scripts, backed by the same OS
        notifications:
      </p>
      <Code lang="ts">
        {`if ((await Notification.requestPermission()) === "granted") {
  const n = new Notification("Build finished", { body: "main is green", tag: "build" });
  n.onclick = () => window.focus();
}`}
      </Code>
      <ul>
        <li>
          <code>new Notification(title, {"{ body, tag, data }"})</code> posts it now;{" "}
          <code>show</code> fires when it is posted and <code>error</code>{" "}
          when the permission is not <code>granted</code>. A second notification with the same{" "}
          <code>tag</code> replaces the first, in the OS too, and the replaced one gets no{" "}
          <code>close</code>. <code>close()</code> removes it and fires <code>close</code>.
        </li>
        <li>
          A click on it in the OS fires <code>onclick</code> and <code>click</code>{" "}
          on the object that posted it. It never reaches{" "}
          <code>onLocalNotificationTapped</code>, and a click after the page reloaded reaches
          nothing.
        </li>
        <li>
          <code>Notification.permission</code> starts as <code>"default"</code>{" "}
          and holds the OS&apos;s answer a moment after the page loads (a notification created
          before then waits for it); <code>Notification.requestPermission()</code>{" "}
          asks the OS, which prompts only while undecided.
        </li>
        <li>
          Differences from a browser: <code>icon</code>, <code>image</code>, <code>badge</code>,
          {" "}
          <code>silent</code>, <code>requireInteraction</code>, <code>actions</code> and{" "}
          <code>vibrate</code>{" "}
          are kept on the object but not shown (the OS notification has the app&apos;s icon, the
          default sound and no buttons; <code>maxActions</code> is{" "}
          <code>0</code>); a dismissal in the OS fires nothing; there is no service-worker{" "}
          <code>showNotification</code>. For buttons, schedules and launch clicks use{" "}
          <code>scheduleNotification</code>.
        </li>
      </ul>
      <p>
        With <code>denext desktop add context-menu</code>, <code>showContextMenu</code> and{" "}
        <code>useContextMenu</code>{" "}
        open the OS&apos;s native menu at the pointer: submenus nest, disabled items show, a
        subtitle is appended to its label, and the call resolves <code>null</code>{" "}
        when the user dismisses the menu. Under denext&apos;s runtime a <code>destructive</code>
        {" "}
        item is drawn in red (macOS, Linux WebKitGTK and the CEF backend&apos;s menus; Windows&apos;
        own menus draw it as a normal item), and an item&apos;s <code>iconPng</code>{" "}
        (a base64 PNG; on macOS a black-and-transparent image is a template image) is drawn next to
        its label where the backend draws menu icons (<code>icons</code>{" "}
        in the capability&apos;s answer: not the CEF backend&apos;s Linux context menus). Without
        the capability, the accessible in-page menu runs instead.
      </p>

      <h2 id="desktop-app-menu">App menu, tray and Dock</h2>
      <p>
        <code>denext/desktop/app</code> drives the app&apos;s own chrome. It needs no capability:
        {" "}
        <code>runDesktop</code>{" "}
        registers it for every app, with keyboard accelerators on every OS plus menu icons and
        tooltips (ask <code>appCapabilities()</code>).
      </p>
      <Code lang="ts">
        {`import { bounce, createTray, onAppMenuItem, setAppMenu, setBadge } from "denext/desktop/app";
import { focusWindow, showWindow } from "denext/desktop/window";

await setAppMenu([
  { label: "File", submenu: [
    { id: "new", label: "New Window", accelerator: "CommandOrControl+N" },
    "separator",
    { role: "quit" },
  ] },
  { label: "Edit", submenu: [{ role: "undo" }, { role: "redo" }, "separator",
    { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }] },
]);
onAppMenuItem((id) => id === "new" && openWindow());

const icon = new Uint8Array(await (await fetch("/tray.png")).arrayBuffer());
const tray = await createTray({ icon, tooltip: "Acme",
  menu: [{ id: "show", label: "Show Acme" }, "separator", { role: "quit" }] });
tray.onMenuItem(async (id) => {
  if (id === "show") await showWindow().then(() => focusWindow());
});

await setBadge(3);                // the Dock / taskbar badge; null clears it
await bounce({ critical: true }); // until the app is focused`}
      </Code>
      <ul>
        <li>
          <code>setAppMenu</code>{" "}
          sets the macOS menu bar, or the window&apos;s menu bar on Windows and Linux. Items take an
          {" "}
          <code>id</code>, <code>label</code>, <code>accelerator</code>{" "}
          (<code>"CommandOrControl+Shift+K"</code>), <code>disabled</code>, <code>checked</code>,
          {" "}
          <code>tooltip</code>, a PNG <code>icon</code>{" "}
          (drawn on macOS, Windows and Linux WebKitGTK; not in the CEF backend&apos;s application
          menu on Windows and Linux: <code>appCapabilities().icons</code>) and{" "}
          <code>destructive</code>{" "}
          (red on macOS, WebKitGTK and CEF&apos;s menus, a normal item in Windows&apos; menus; where
          {" "}
          <code>appCapabilities().destructive</code> holds); <code>{"{ label, submenu }"}</code>
          {" "}
          nests; <code>{"{ role }"}</code> is a standard item the OS handles (<code>copy</code>,
          {" "}
          <code>paste</code>, <code>selectAll</code>, <code>undo</code>, <code>redo</code>,{" "}
          <code>quit</code>, <code>about</code>, <code>hide</code>, <code>minimize</code>,{" "}
          <code>toggleFullScreen</code>, …).
        </li>
        <li>
          <code>createTray</code>{" "}
          adds a status icon (the macOS menu bar, the Windows notification area, Linux&apos;s
          AppIndicator area) with a tooltip, a menu and click events; <code>update</code>,{" "}
          <code>getBounds</code> and <code>destroy</code>{" "}
          are on the handle. In a tray menu on Windows the <code>quit</code>{" "}
          role is a "Quit" item that quits the app, and the macOS-only roles are left out. A page
          load removes the trays the previous page created (their handlers went with it), so create
          them at startup. Where no icon can be shown (a Linux session with no tray host, such as
          stock GNOME without the AppIndicator extension), <code>appCapabilities()</code> reports
          {" "}
          <code>tray: false</code> with a <code>trayReason</code>, and <code>createTray</code>{" "}
          rejects <code>unsupported</code> with that reason in{" "}
          <code>error.data.reason</code>. A tray-only app (its window hidden) gets its window shown
          instead (<code>error.data.windowShown</code>), so it is never left unreachable.
        </li>
        <li>
          <code>setBadge</code> badges the Dock icon (macOS), and prefixes the window titles with
          {" "}
          <code>"(N) "</code>{" "}
          on Windows and Linux; under denext&apos;s runtime, a count shows on the app&apos;s
          launcher where a dock reads launcher badges (Ubuntu&apos;s dock, Dash to Dock,
          Plasma&apos;s task manager), and <code>appCapabilities().badgeShows</code>{" "}
          says which (<code>"dock"</code>, <code>"launcher-entry"</code> or{" "}
          <code>"title"</code>, with <code>badgeReason</code>). <code>bounce</code>{" "}
          bounces the Dock icon, flashes the taskbar button or marks the window urgent.
        </li>
        <li id="desktop-dock-menu">
          The Dock menu is <code>denext/mobile</code>&apos;s <code>setQuickActions</code> /{" "}
          <code>onQuickAction</code>: the same calls that set an iOS or Android app&apos;s
          home-screen quick actions set the Dock icon&apos;s menu on macOS and taskbar Jump List
          Tasks on Windows where <code>appCapabilities().dockMenu</code> is <code>true</code>{" "}
          (Linux has none, and the call does nothing where unsupported). On the Dock an entry may
          also be a separator (
          <code>{`{ type: "separator" }`}</code>), a submenu (<code>{`{ title, submenu }`}</code>)
          or a disabled or checked action (<code>enabled: false</code>,{" "}
          <code>checked: true</code>); on iOS and Android a separator is left out,{" "}
          <code>enabled</code> / <code>checked</code> are ignored and a submenu is refused (a{" "}
          <code>TypeError</code>). A choice reaches one page only: the key window&apos;s if it
          listens with{" "}
          <code>onQuickAction</code>, else the page of the window focused most recently that does.
        </li>
        <li>
          The backend has a Dock menu of its own: <code>setDockMenu(items | null)</code> and{" "}
          <code>onDockMenuItem(fn)</code> on what <code>runDesktop()</code>{" "}
          resolves with and on an extension&apos;s host, or{" "}
          <code>runDesktop({`{ dockMenu, onDockMenuItem }`})</code>. Items are{" "}
          <code>{`{ id, label, enabled?, checked? }`}</code>, <code>{`{ type: "separator" }`}</code>
          {" "}
          and <code>{`{ label, submenu }`}</code>; ids are non-empty and unique (a bad menu throws
          {" "}
          <code>validation</code>, and fails the launch from{" "}
          <code>runDesktop</code>). The backend&apos;s items come first, then a separator and the
          pages&apos; quick actions; an id both use is refused, whichever sets it second. Every
          click on the Dock menu, the backend&apos;s items and the pages&apos; alike, reaches the
          backend once, with <code>(id, {`{ keyWindow }`})</code> (<code>{`{ id, key? }`}</code>, or
          {" "}
          <code>null</code>{" "}
          with no window open: the clicks arrive with none open too); the backend&apos;s own items
          never reach a page. <code>app.windows.closed()</code>{" "}
          lists the keyed windows the user closed, most recent first, as <code>onDockReopen</code>
          {" "}
          gets them, so a Dock menu can offer them:
          <Code lang="ts">
            {`// desktop.ts
type OpenOptions = Parameters<typeof app.windows.open>[0];
const app: Awaited<ReturnType<typeof runDesktop>> = await runDesktop({
  dockMenu: [{ id: "new-window", label: "New Window" }],
  onDockMenuItem: (id: string) => {
    if (id === "new-window") return void open({ url: "/", key: crypto.randomUUID() });
    const closed = app.windows.closed().find((c) => \`reopen:\${c.key}\` === id);
    if (closed) open({ url: closed.url, key: closed.key });
  },
});
// The closed windows as a submenu, refreshed as windows close.
const refreshDock = () =>
  app.setDockMenu([
    { id: "new-window", label: "New Window" },
    { label: "Reopen", submenu: app.windows.closed().map((c) =>
      ({ id: \`reopen:\${c.key}\`, label: c.title ?? c.key })) },
  ]);
const open = (options: OpenOptions) => app.windows.open(options).onClosed(refreshDock);`}
          </Code>
        </li>
        <li id="desktop-menu-read-back">
          The menus read back, for self-tests: <code>getApplicationMenu(window?)</code> and{" "}
          <code>getDockMenu()</code> on{" "}
          <code>runDesktop()</code>&apos;s result and an extension&apos;s host (a window by id or
          app key, <code>not_found</code>{" "}
          when none is open; left out, the macOS menu bar as it shows now), and{" "}
          <code>getAppMenu()</code> (the calling window&apos;s) / <code>getDockMenu()</code> in{" "}
          <code>denext/desktop/app</code>, answer the native menu as the OS holds it: items{" "}
          <code>
            {`{ type, label, id?, role?, enabled, checked, visible, accelerator?, submenu? }`}
          </code>{" "}
          (<code>MenuSnapshotItem</code>), the items the OS or the runtime added included.{" "}
          <code>null</code> with no menu and where the runtime has no read-back:{" "}
          <code>appCapabilities().menuSnapshot</code> is <code>true</code>, <code>false</code>, or
          {" "}
          <code>"unknown"</code> on a runtime that has the calls but does not say.
        </li>
        <li>
          <code>setProgress(value, {"{ mode? }"})</code> (also <code>app.setProgress</code> in{" "}
          <code>desktop.ts</code>) draws a progress bar (<code>0</code>–<code>1</code>, or{" "}
          <code>null</code> to clear; modes <code>"normal"</code>, <code>"indeterminate"</code>,
          {" "}
          <code>"error"</code>,{" "}
          <code>"paused"</code>) on the macOS Dock tile, Windows taskbar button, or Linux Unity
          launcher entry (<code>appCapabilities().progress</code> / <code>progressShows</code> /
          {" "}
          <code>progressReason</code>).
        </li>
        <li>
          <code>isActive()</code>, <code>onActivate(fn)</code>, and <code>onDeactivate(fn)</code>
          {" "}
          (page and backend) track OS-level app activation even with zero windows open where the
          runtime exposes native activation hooks, falling back to window focus tracking on older
          runtimes.
        </li>
        <li>
          <code>getAccessibilitySettings()</code> and <code>onAccessibilityChange(fn)</code>{" "}
          (page and backend; check <code>appCapabilities().accessibility</code>) report OS-level
          {" "}
          <code>reduceMotion</code>, <code>highContrast</code>, <code>invertedColors</code>,{" "}
          <code>reduceTransparency</code>, and <code>screenReader</code> preferences, rejecting{" "}
          <code>unsupported</code> (501) on older runtimes without native accessibility hooks.
        </li>
        <li>
          <code>setDockVisible(false)</code>{" "}
          hides the app&apos;s Dock icon (an accessory app: a menu-bar app or a companion), and{" "}
          <code>desktop.app.dock: false</code>{" "}
          does it at launch. On Windows and Linux there is no app-level icon (the call answers{" "}
          <code>false</code>).
        </li>
        <li>
          <code>setActivationPolicy("regular" | "accessory" | "prohibited")</code> and{" "}
          <code>getActivationPolicy()</code> drive the macOS activation policy (Electron&apos;s{" "}
          <code>app.setActivationPolicy</code>): a tray app is <code>"accessory"</code>{" "}
          (no Dock icon, no menu bar); for a Dock icon only while its window is open, use{" "}
          <code>desktop.app.dock: "while-window-open"</code>, never a switch to{" "}
          <code>"regular"</code> and back (see{" "}
          <a href="#desktop-tray-dock-recents">Tray apps and the Dock&apos;s recent apps</a>).
          Switching to <code>"regular"</code>{" "}
          also brings the app to the front. Windows and Linux have no policy: there{" "}
          <code>"regular"</code>{" "}
          shows the main window&apos;s taskbar entry and the others hide it, as{" "}
          <code>"accessory"</code> hides it at launch. <code>desktop.app.activationPolicy</code> (or
          {" "}
          <code>dock: false</code>, which means{" "}
          <code>"accessory"</code>) is the policy the app starts in: denext writes it to the
          packaged app&apos;s <code>laufey-launch.json</code> (<code>LAUFEY_ACTIVATION_POLICY</code>
          {" "}
          for <code>denext desktop run</code> /{" "}
          <code>dev</code>), so no Dock icon flashes at launch. Both need denext&apos;s runtime
          (<code>activationPolicy</code> in{" "}
          <code>appCapabilities()</code>); on an older runtime the policy falls back to showing or
          hiding the Dock icon once the backend starts.
        </li>
      </ul>
      <h3 id="desktop-tray-icons">Tray icons per OS, and a tray title</h3>
      <p>
        Each OS wants its own tray art: the macOS menu bar draws a black-and-transparent template
        image (about 18 pt, so a 36 px PNG for Retina) that the system tints for light and dark menu
        bars, while the Windows notification area shows full-colour art, ideally with a variant for
        a dark taskbar. <code>icon</code> takes one image for every OS, or{" "}
        <code>{"{ macos, windows, linux, default }"}</code>, each an image or{" "}
        <code>{"{ icon, iconDark }"}</code>: the running OS&apos;s entry is shown, else{" "}
        <code>default</code>. It works the same in <code>desktop.tray.icon</code>{" "}
        (paths in the export),{" "}
        <code>runDesktop({"{ tray: { icon } }"})</code>, the backend handle&apos;s{" "}
        <code>update</code>, and <code>createTray</code> / <code>tray.update</code>{" "}
        in a page (PNG bytes or base64). An entry&apos;s own <code>iconDark</code>{" "}
        wins over a separate <code>iconDark</code>. A set that names neither the running OS nor{" "}
        <code>default</code> is an error: <code>createTray</code> rejects{" "}
        <code>validation</code>, and <code>desktop.tray</code> fails at launch.
      </p>
      <p>
        <code>title</code>{" "}
        is short text beside the icon in the macOS menu bar (a count, a timer), as Electron&apos;s
        {" "}
        <code>tray.setTitle</code>, and <code>null</code> removes it. It is shown where{" "}
        <code>appCapabilities().trayTitle</code> is <code>true</code>{" "}
        (a Deno Desktop runtime whose tray has{" "}
        <code>setTitle</code>, on macOS); elsewhere it is accepted and not shown, so keep the same
        information in the tooltip or menu too.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
tray: {
  icon: {
    macos: "/tray-template.png",                              // black + transparent
    windows: { icon: "/tray.png", iconDark: "/tray-light.png" }, // dark taskbar variant
    default: "/tray.png",                                     // Linux and the rest
  },
  title: "0",
}

// a page
import { createTray } from "denext/desktop/app";
const tray = await createTray({ icon: { macos: template, default: colour }, title: "3" });
await tray.update({ title: String(unread) });`}
      </Code>
      <h3 id="desktop-tray-dock-recents">Tray apps and the Dock&apos;s recent apps</h3>
      <p>
        On macOS an app that is installed under <code>/Applications</code>{" "}
        (at any depth, nested helper apps included) and not kept in the Dock gets a tile in the
        Dock&apos;s recent-apps section (with &ldquo;Show suggested and recent apps in Dock&rdquo;
        on) whenever its running Dock tile goes away: when it quits, and also when a{" "}
        <code>"regular"</code> app switches back to{" "}
        <code>"accessory"</code>. A tray app that becomes regular while its window is open therefore
        lands in the recents, and comes back there after the user removes it; macOS has no opt-out.
        An app that is accessory from launch to quit never has a running tile, so it never appears
        there. The Dock records only apps under <code>/Applications</code>: one run from{" "}
        <code>~/Applications</code>, its Application Support folder or anywhere else gets the
        running tile and Cmd-Tab while regular and leaves no recents entry. Apple documents none of
        this, so a tray app that may be installed under <code>/Applications</code>{" "}
        never turns regular itself.
      </p>
      <p>
        For a Dock icon while a window is open, <code>desktop.app.dock: "while-window-open"</code>
        {" "}
        gives a tray app a Dock icon and a Cmd-Tab entry exactly while one of its windows is showing
        (not the tray panel, not an overlay; a minimized window counts), and never a recents tile:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  desktop: {
    app: {
      name: "Fleet",
      identifier: "dev.example.fleet",
      keepAlive: true,
      dock: "while-window-open", // accessory, with a Dock icon while a window shows
    },
    tray: { icon: "/tray.png", menu: [{ id: "open", label: "Open Fleet" }] },
  },
};`}
      </Code>
      <ul>
        <li>
          The app itself stays <code>"accessory"</code> from launch to quit.{" "}
          <code>denext desktop package</code> builds a small helper app into{" "}
          <code>Contents/Helpers/&lt;Name&gt;.app</code>{" "}
          (compiled with clang from the Xcode Command Line Tools for the app&apos;s architectures,
          with the app&apos;s name, icon and version, and its own identifier,{" "}
          <code>&lt;identifier&gt;.dock</code>), signed with the app&apos;s identity and notarized
          with it. While a window shows, the app copies it into its data folder (
          <code>
            ~/Library/Application Support/&lt;identifier&gt;/dock-helper/&lt;Name&gt;.app
          </code>, again whenever the bundled copy&apos;s files differ) and opens it through
          LaunchServices: a regular app with no window of its own, which holds the Dock icon. The
          copy is outside{" "}
          <code>/Applications</code>, so the Dock records no recents tile for it either. Its baked
          grants are the write of that folder and the run of <code>/usr/bin/open</code>{" "}
          (the copy itself is never a run grant: Deno denies writes to a program it may run and to
          the folders above it, so the app could not keep the copy up to date).
        </li>
        <li>
          Clicking the helper&apos;s Dock icon, or switching to it with Cmd-Tab, brings the
          app&apos;s key window to the front (un-minimized). The helper&apos;s Quit (its Dock menu,
          Cmd-Q while it is in front, or a <code>quit</code>{" "}
          Apple event) never quits the app: it closes the app&apos;s windows as their close buttons
          would (a page that guards its close is asked; the tray panel and overlays stay), so the
          icon goes and a tray app keeps running. An app that is not kept alive quits with its last
          window, as it always does. Only the app&apos;s own Quit (its tray menu,{" "}
          <code>quitApp()</code>) and the end of the OS session quit it; <code>onBeforeQuit</code>
          {" "}
          guards never see the Dock&apos;s Quit. Closing the last window takes the icon away;
          quitting the app ends the helper with it. Launched on its own (Spotlight, a tile the user
          kept in the Dock) the helper opens the app instead, which reopens its window as a Dock
          click would.
        </li>
        <li>
          The app and the helper talk over a loopback connection: before opening the helper the app
          writes the port, a fresh token and its process id to a file beside the copy (the folder is
          the user&apos;s own, 0700), and takes only the connection that presents that token. The
          helper leaves when the connection closes, so it never outlives the app. The helper&apos;s
          windows list in the Dock menu and App Exposé is empty, and the menu bar stays the
          accessory app&apos;s (none). Cmd+W closes the key window through the runtime&apos;s
          built-in Close Window item where the runtime adds one (denext&apos;s pinned runtime); on
          an older runtime handle Cmd+W in the page (a <code>keydown</code> with{" "}
          <code>metaKey</code> calling <code>closeWindow()</code>).
        </li>
        <li>
          Where the helper cannot run (a <code>denext desktop run</code> / <code>dev</code>{" "}
          build has none; the copy or the launch failed; it kept crashing) the app warns once and
          keeps the accessory behaviour: its windows, with no Dock icon. It needs{" "}
          <code>desktop.app.identifier</code>, and cannot be combined with{" "}
          <code>desktop.permissions: "strict"</code>{" "}
          (the app reads the helper from its own bundle) or{" "}
          <code>activationPolicy: "regular"</code>. On Windows and Linux, where a window&apos;s
          taskbar entry already lasts as long as the window, the value means <code>true</code>.
        </li>
      </ul>
      <p>
        With or without the helper, keep a tray app accessory for good:{" "}
        <code>desktop.app.activationPolicy: "accessory"</code> (or <code>dock: false</code> /{" "}
        <code>"while-window-open"</code>) and no{" "}
        <code>setActivationPolicy("regular")</code>. Bring its window up with the window ref&apos;s
        {" "}
        <code>focus()</code> (<code>app.windows.byKey(key)?.focus()</code>, after{" "}
        <code>windows.open</code> for a new one) in <code>desktop.ts</code>, or{" "}
        <code>focusWindow()</code> from <code>denext/desktop/window</code>{" "}
        in a page: on macOS it activates the app ignoring other apps (the cooperative activation of
        recent macOS versions often leaves an accessory app&apos;s window behind the active app),
        makes the window key and orders it in front, without changing the activation policy. Where
        the runtime&apos;s focus only activates the app, the window still comes up and takes the
        keyboard when macOS grants the activation. An accessory app has no menu bar: the editing
        shortcuts (Cmd+C, Cmd+V, Cmd+X, Cmd+A, Cmd+Z) and Cmd+Q still work through the host&apos;s
        built-in menu while the app sets none of its own, and so does Cmd+W where the runtime adds
        Close Window to it (denext&apos;s pinned runtime; see{" "}
        <a href="#desktop-close-window-item">Close Window</a>). On an older runtime nothing closes
        the window on Cmd+W, so handle it in the page (a <code>keydown</code> with{" "}
        <code>metaKey</code> calling <code>closeWindow()</code>).
      </p>
      <h3 id="desktop-backend-tray">A tray owned by the backend, and its panel</h3>
      <p>
        A tray-first app (a menu-bar app) wants its icon before any page loads and never removed by
        a reload. <code>desktop.tray</code> makes it in{" "}
        <code>runDesktop</code>, with an icon from the export, a tooltip, a menu and, optionally, a
        panel at the icon: the runtime&apos;s{" "}
        <code>Tray.attachPanel</code>, a frameless window that never activates the app, toggled by a
        click on the icon and hidden when it loses the focus. denext places it under a menu-bar icon
        or above a bottom taskbar icon, inside the display&apos;s work area (Linux reports no icon
        position, so it opens where it last was).
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  desktop: {
    app: { dock: false },        // keepAlive is on with a tray
    window: { show: false },     // no window at launch
    tray: {
      icon: "/tray.png",         // public/tray.png
      tooltip: "My App",
      menu: [{ id: "open", label: "Open My App" }, { separator: true }, { role: "quit" }],
      panel: { url: "/panel", width: 360, height: 480 },
    },
  },
};

// desktop.ts: the backend hears the clicks first, and hears them with every window hidden
const app = await runDesktop({
  ...resolved,
  tray: {
    onMenuItem: (id) => id === "open" && app.windows.get("main")?.show(),
    onDoubleClick: () => app.windows.open({ url: "/images" }).onClosed(() => syncDock()),
  },
});
app.tray?.update({ tooltip: "2 VMs running" });
app.tray?.on("mouseenter", () => void refreshTooltip()); // hover (macOS, Windows)

// any page (while its window shows)
import { getTray, toggleTrayPanel } from "denext/desktop/app";
const tray = await getTray(); // the same tray in every window; null without one
tray?.onClick((_e, click) => click?.modifiers.ctrl && tray.popUpMenu()); // Control-click: the menu`}
      </Code>
      <p>
        Under denext&apos;s runtime every tray event carries the runtime&apos;s detail (
        <code>button</code>, <code>modifiers</code>, <code>x</code> / <code>y</code>,{" "}
        <code>double</code>; <code>null</code> on an older runtime): <code>onClick</code>{" "}
        hears the primary button, a right click is <code>contextmenu</code>, a middle click{" "}
        <code>auxclick</code>, and hover is <code>mouseenter</code> / <code>mouseleave</code>{" "}
        (macOS, Windows), through <code>tray.on(type, handler)</code> in a page or the handle&apos;s
        {" "}
        <code>on</code> (and <code>runDesktop({"{ tray: { onContextMenu } }"})</code>) in{" "}
        <code>desktop.ts</code>. A right click opens the tray&apos;s menu by itself;{" "}
        <code>popUpMenu()</code>{" "}
        opens it from another gesture, a Control-click say (not on Linux, where the tray host opens
        it). <code>appCapabilities()</code> says what this OS delivers (<code>trayRightClick</code>,
        {" "}
        <code>trayMiddleClick</code>, <code>trayHover</code>, <code>trayModifiers</code>,{" "}
        <code>trayPosition</code>, <code>trayPopUpMenu</code>), from the runtime&apos;s{" "}
        <code>Deno.Tray.capabilities()</code>. The panel toggles on a plain left click only. On
        macOS a tray with a menu and no panel opens its menu on a plain left click as well, as an
        Electron tray does; a click handler in <code>desktop.ts</code> (
        <code>runDesktop({"{ tray: { onClick } }"})</code> or the handle&apos;s{" "}
        <code>onClick</code>) takes the left click instead.
      </p>
      <p>
        Its clicks reach the backend&apos;s handlers and every window&apos;s page;{" "}
        <code>showTrayPanel</code>, <code>hideTrayPanel</code> and <code>toggleTrayPanel</code>{" "}
        drive the panel. A page hears them only while it runs, though: under an older Deno Desktop
        runtime a window that does not show may have its page suspended until it shows again
        (WKWebView does that on macOS), so a menu item handled by a hidden main window&apos;s page
        does nothing there. Under denext&apos;s runtime a hidden page is only throttled (
        <a href="#desktop-background-throttling">background throttling</a>) and keeps handling
        events, so a tray app can rely on its hidden pages again; on an older runtime, or to act
        with no page at all, answer the menu items and the double click in{" "}
        <code>desktop.ts</code>, in the app&apos;s process: the handle&apos;s{" "}
        <code>onMenuItem</code> / <code>onDoubleClick</code>, with <code>app.windows</code>{" "}
        to open and show windows (each ref has <code>visible</code>, <code>getBounds()</code> and
        {" "}
        <code>onClosed()</code>) and their <code>focus()</code> to bring one to the front, and{" "}
        <code>desktop.app.dock: "while-window-open"</code>{" "}
        for a Dock icon while a window shows (<a href="#desktop-tray-dock-recents">above</a>).
        denext warns once when a menu item is chosen with no window showing and no{" "}
        <code>onMenuItem</code> in{" "}
        <code>desktop.ts</code>. A page cannot destroy it. Where the session has no tray host the
        app gets no icon, its main window is shown instead, and it is no longer kept alive by the
        tray. <a href="/docs/examples">examples/hangar</a> is a tray-first app built this way.
      </p>
      <h3 id="desktop-user-activity">Handoff and Spotlight</h3>
      <p>
        On macOS, under denext&apos;s runtime, <code>setUserActivity</code>{" "}
        makes what the user is doing the app&apos;s current{" "}
        <code>NSUserActivity</code>: Handoff offers it on the user&apos;s other devices, and{" "}
        <code>searchable: true</code> indexes it in Spotlight. <code>onUserActivityContinued</code>
        {" "}
        gets each activity the user continues (from another Mac, or a Spotlight result), including
        the one that launched the app. A type is continued only when the bundle lists it in{" "}
        <code>NSUserActivityTypes</code>: list them in <code>desktop.macos.userActivityTypes</code>
        {" "}
        and the package script writes them there. Windows and Linux have no user activities:{" "}
        <code>setUserActivity</code> resolves <code>false</code> there.
      </p>
      <Code lang="ts">
        {`import { clearUserActivity, onUserActivityContinued, setUserActivity } from "denext/desktop/app";

await setUserActivity({
  type: "com.example.notes.editing", // listed in desktop.macos.userActivityTypes
  title: note.title,
  url: \`https://notes.example.com/n/\${note.id}\`, // opened in a browser where the app isn't
  userInfo: { noteId: note.id },
  keywords: ["note"],
  searchable: true, // Spotlight; handoff defaults to true
});
onUserActivityContinued(({ type, userInfo }) => {
  if (type === "com.example.notes.editing") openNote(userInfo.noteId); // untrusted input
});
await clearUserActivity(); // the user left the note`}
      </Code>

      <h3 id="desktop-shortcuts">Global shortcuts and launch at login</h3>
      <p>
        Two opt-in capabilities, each needing denext&apos;s pinned runtime.{" "}
        <code>denext desktop add global-shortcuts</code> enables <code>registerShortcut</code>{" "}
        (macOS hot keys with no Accessibility prompt, Windows{" "}
        <code>RegisterHotKey</code>, X11 key grabs, and the XDG GlobalShortcuts portal on Wayland,
        where the user approves each shortcut). A registered combination reaches the app whichever
        app has the focus, and the other app no longer sees it, so register only what the user asked
        for. <code>denext desktop add launch-at-login</code> enables <code>getLaunchAtLogin</code> /
        {" "}
        <code>setLaunchAtLogin</code> (a macOS 13+ login item, a Windows <code>Run</code>{" "}
        value, a Linux XDG autostart entry, named after{" "}
        <code>desktop.app.identifier</code>); turn it on from a setting the user controls. Each
        bakes an unscoped <code>--allow-sys</code>, which the pinned runtime requires for it (see
        {" "}
        <a href="#desktop-capabilities">the capability table</a>).
      </p>
      <Code lang="ts">
        {`import {
  registerShortcut,
  setLaunchAtLogin,
  shortcutCapabilities,
  unregisterAllShortcuts,
} from "denext/desktop/app";

const quick = await registerShortcut("CommandOrControl+Shift+Space", () => toggleQuickEntry());
// rejects with code "conflict" (another app holds it), "denied" (Wayland), "unsupported", …
await quick.unregister();

await unregisterAllShortcuts(); // e.g. when the user turns the feature off
const { globalShortcuts, userBinds } = await shortcutCapabilities(); // userBinds: Wayland's portal

const state = await setLaunchAtLogin(true);
if (state === "requires-approval") hint("Allow Acme in System Settings › Login Items");`}
      </Code>

      <h3 id="desktop-default-browser">Default browser</h3>
      <p>
        A browser built on Deno Desktop sets <code>desktop.app.webBrowser: true</code> (with{" "}
        <code>desktop.app.identifier</code>). The package scripts then declare it a web browser,
        which every OS requires before it offers an app as the default: the macOS{" "}
        <code>Info.plist</code> lists <code>http</code> and <code>https</code> in{" "}
        <code>CFBundleURLTypes</code> and an HTML viewer in{" "}
        <code>CFBundleDocumentTypes</code>, the Windows <code>.msi</code>{" "}
        registers it with Default Programs (
        <code>RegisteredApplications</code>, a <code>StartMenuInternet</code> entry whose{" "}
        <code>URLAssociations</code> name a ProgID opening the URL), and the Linux{" "}
        <code>.desktop</code> entry claims <code>x-scheme-handler/http</code>,{" "}
        <code>x-scheme-handler/https</code> and <code>text/html</code> with an <code>Exec</code>
        {" "}
        that takes <code>%u</code>. Packaging bakes an unscoped <code>--allow-sys</code>.
      </p>
      <p>
        <code>isDefaultBrowser()</code> / <code>defaultBrowserStatus()</code>{" "}
        say whether the app handles both schemes and whether <code>setAsDefaultBrowser()</code>{" "}
        can make it so (
        <code>canSet</code>, with a <code>reason</code>{" "}
        when not: an unpackaged run, a tarball or AppImage with no installed entry). Asking differs
        per OS: macOS shows its own confirmation (
        <code>declined</code>{" "}
        when the user keeps the other browser); Windows lets only the user choose, so the call opens
        Settings › Default apps at the app (<code>settings-opened</code>: read the status again once
        the app is focused); Linux sets it with{" "}
        <code>xdg-settings</code>. The page imports them from <code>denext/desktop/app</code> (
        <code>setAsDefaultBrowser</code> must run in the user&apos;s click), <code>desktop.ts</code>
        {" "}
        from{" "}
        <code>denext/desktop</code>. They need denext&apos;s pinned runtime (elsewhere they reject
        {" "}
        <code>unsupported</code>).
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  desktop: { app: { identifier: "com.acme.browser", webBrowser: true } },
};

// a page
import { defaultBrowserStatus, setAsDefaultBrowser } from "denext/desktop/app";

const { isDefault, canSet, reason } = await defaultBrowserStatus();
makeDefaultButton.onclick = async () => {
  const { result, status } = await setAsDefaultBrowser();
  // "ok" | "declined" | "settings-opened" | "not-supported" | "failed"
  if (result === "not-supported") hint(status.reason);
};`}
      </Code>
      <p id="desktop-default-browser-links">
        <strong>What the app receives.</strong> Each <code>http</code> / <code>https</code>{" "}
        link the OS hands the app — the one that started it, one opened while it runs (macOS) and
        one a later launch forwards (<code>desktop.app.singleInstance</code>, Windows and Linux) —
        reaches <code>onOpenUrl</code> as <code>{"{ url, launch }"}</code>: in the page from{" "}
        <code>denext/desktop/app</code>, each link delivered once to the handlers present (the
        cold-start one waits for the first), and in the backend as{" "}
        <code>runDesktop({"{ onOpenUrl }"})</code>, <code>onOpenUrl(fn)</code>{" "}
        on its result and an extension&apos;s <code>host.onOpenUrl(fn)</code>{" "}
        (the cold-start link replayed to a hook added later). Both get every link, so handle each in
        one place. Web links never reach <code>onDeepLink</code> and are never{" "}
        <code>openAuthSession</code> callbacks: <code>http</code> and <code>https</code>{" "}
        can&apos;t be listed in{" "}
        <code>desktop.app.deepLinks</code>. An HTML file opened with the app (a double click, Open
        With, a drop on the Dock icon) is an opened file like any other: <code>onOpenFile</code>
        {" "}
        from <code>denext/mobile</code>{" "}
        gets a read-only handle. The URL is untrusted input (any program of the user can open one
        with the app). Without <code>desktop.app.webBrowser</code>{" "}
        web links are dropped; the runtime must pass them through (denext&apos;s pinned runtime does
        once it carries the default-browser support).
      </p>
      <Code lang="ts">
        {`// a page
import { onOpenUrl } from "denext/desktop/app";
onOpenUrl(({ url, launch }) => openTab(url, { focus: !launch }));

// or desktop.ts
await runDesktop({
  ...(await resolveDesktopCapabilities(config, { base: import.meta.url })),
  onOpenUrl: ({ url }) => console.log("open", url),
});`}
      </Code>

      <h3 id="desktop-media-capture">The microphone and camera</h3>
      <p>
        A page captures with the web&apos;s own <code>navigator.mediaDevices.getUserMedia</code>
        {" "}
        (a voice UI, a video call). On denext&apos;s runtime the window refuses every request by
        default. <code>denext desktop add microphone</code> (and{" "}
        <code>camera</code>) grants the device to the app&apos;s own origin alone (<code>
          desktop.app.origin
        </code>, else{" "}
        <code>app://localhost</code>): never another origin the window navigates to, and never a
        sub-frame of another origin, even one the page delegates the device to with{" "}
        <code>allow="microphone"</code>{" "}
        (on Linux, where WebKitGTK does not say which frame asks, such a delegation is honoured).
        Packaging writes three things:
      </p>
      <ul>
        <li>
          the grant in the packaged app&apos;s <code>laufey-launch.json</code>{" "}
          (<code>"mediaCapture"</code>), which the webview backend enforces natively: WKWebView,
          CEF, WebView2 and WebKitGTK alike. It needs denext&apos;s Deno Desktop runtime. An older
          runtime does not enforce it (each engine asks, or refuses, by its own rules, for whatever
          origin asks), so <code>denext desktop package</code>{" "}
          refuses to package the microphone or camera on one, and <code>denext doctor</code>{" "}
          says so;
        </li>
        <li>
          that grant replaces any <code>desktop.app.mediaCapture</code> in deno.json:{" "}
          <code>deno desktop</code>{" "}
          writes deno.json&apos;s into the launch file, and denext rewrites the file after it, so
          the packaged app grants exactly the kinds <code>desktop.capabilities</code>{" "}
          turns on, to the app origin, and no other origin. <code>denext desktop package</code>{" "}
          warns and <code>denext doctor</code> reports it when deno.json sets a different grant;
        </li>
        <li>
          on macOS, <code>NSMicrophoneUsageDescription</code> /{" "}
          <code>NSCameraUsageDescription</code> in{" "}
          <code>Info.plist</code>: the text macOS shows when it asks the user, from{" "}
          <code>{"{ usageDescription }"}</code>{" "}
          (default: &quot;&lt;app&gt; uses your microphone.&quot;). Without it macOS would end the
          app the first time the page captures, and the webview backend&apos;s WKWebView does not
          expose <code>navigator.mediaDevices</code> at all: a packaged macOS app without the{" "}
          <code>microphone</code> or <code>camera</code> capability sees it as{" "}
          <code>undefined</code>, so feature-detect it before calling <code>getUserMedia</code>;
        </li>
        <li>
          on macOS, <code>NSSpeechRecognitionUsageDescription</code> in <code>Info.plist</code> when
          {" "}
          <code>microphone</code> sets{" "}
          <code>{"{ speechRecognitionUsageDescription }"}</code>: the text macOS shows before the
          window&apos;s own speech recognition (WebKit&apos;s <code>webkitSpeechRecognition</code>)
          {" "}
          may run. It is written only when set and needs no entitlement. denext has no native speech
          recognition API of its own;
        </li>
        <li>
          on a signed macOS build, the Hardened Runtime entitlements{" "}
          <code>com.apple.security.device.audio-input</code> /{" "}
          <code>com.apple.security.device.camera</code> (a <code>false</code> in{" "}
          <code>desktop.macos.entitlements</code> wins).
        </li>
      </ul>
      <p>
        <strong>Capture works only in a packaged app, on denext&apos;s runtime.</strong>{" "}
        The grant, the usage descriptions and the entitlements are all written by{" "}
        <code>denext desktop package</code>. An unpackaged window (<code>denext desktop run</code> /
        {" "}
        <code>dev</code>) has none of them, so it has no grant: denext&apos;s runtime refuses{" "}
        <code>getUserMedia</code> with <code>NotAllowedError</code>, and <code>desktop run</code> /
        {" "}
        <code>dev</code>{" "}
        say so when the capability is on. Build and test the capture UI in the browser with{" "}
        <code>denext dev</code>, where the browser asks, then try it in a packaged build. A grant
        only lets the request past the window; the OS still has its own say:
      </p>
      <ul>
        <li>
          <strong>macOS</strong>{" "}
          asks the user once per app (System Settings › Privacy &amp; Security › Microphone /
          Camera), showing the{" "}
          <code>usageDescription</code>. A signed build needs the device entitlements packaging
          adds; an unsigned or ad-hoc signed build may be refused without a prompt. A refusal
          reaches the page as <code>NotAllowedError</code>.
        </li>
        <li>
          <strong>Windows</strong>{" "}
          needs nothing at packaging. It has privacy switches (Settings › Privacy &amp; security ›
          Microphone / Camera): one for the whole device, the user&apos;s{" "}
          &quot;Microphone access&quot;, and &quot;Let desktop apps access your microphone&quot;,
          which covers every Deno Desktop app. With one off, the window refuses the device itself
          (<code>NotAllowedError</code>, before any grant),{" "}
          <code>checkPermission("microphone")</code> from <code>denext/mobile</code> reads{" "}
          <code>"blocked"</code>, and <code>appCapabilities()</code> from{" "}
          <code>denext/desktop/app</code> reports <code>microphoneAccess: "denied"</code>{" "}
          (<code>cameraAccess</code> for the camera) with the switch in{" "}
          <code>microphoneAccessReason</code>, so the app can send the user to Settings. Each
          request reads the switches again, so turning one back on works without a relaunch. This
          needs a runtime with laufey&apos;s privacy-switch check (denext&apos;s has it); on an
          older one these facts read <code>"unknown"</code>{" "}
          and the engine fails to open the device with an error of its own.
        </li>
        <li>
          <strong>Linux</strong>{" "}
          has no consent of its own for these devices: the grant is the only gate (with
          WebKitGTK&apos;s sub-frame caveat above). A Flatpak&apos;s camera portal would ask too,
          but denext doesn&apos;t package Flatpaks.
        </li>
      </ul>
      <p>
        WebRTC on Linux needs the CEF backend. No distribution builds WebKitGTK with WebRTC, so on
        the webview backend <code>RTCPeerConnection</code> is undefined in the Linux app;{" "}
        <code>getUserMedia</code>{" "}
        itself works, so an app that only records is fine. An app that uses WebRTC gives Linux the
        CEF backend in <code>denext.config.ts</code>:{" "}
        <code>desktop: {"{"} backend: {"{"} linux: "cef" {"}"} {"}"}</code>{" "}
        (Chromium, about 150 MB larger, on Linux only; macOS and Windows keep the system WebView,
        which has WebRTC). <code>denext desktop doctor --linux</code> and <code>denext doctor</code>
        {" "}
        warn when the microphone or camera is on with the webview backend, and{" "}
        <code>denext desktop package</code> warns once for a Linux target.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
desktop: {
  capabilities: {
    microphone: { usageDescription: "Acme listens while you hold the talk key." },
  },
  // WebRTC on Linux too: Chromium there, the system WebView on macOS and Windows.
  backend: { linux: "cef" },
},

// the page
const stream = await navigator.mediaDevices.getUserMedia({ audio: true });`}
      </Code>

      <h3 id="desktop-devtools">DevTools</h3>
      <p>
        The web inspector (F12, the context menu, Safari&apos;s Develop menu, remote debugging) is
        on in <code>denext desktop dev</code> and{" "}
        <code>denext desktop run</code>, and OFF in a packaged app.{" "}
        <code>desktop.inspectable: true</code> ships an inspectable build; <code>false</code>{" "}
        also turns it off in <code>run</code>. The package scripts write it to the app&apos;s{" "}
        <code>laufey-launch.json</code> (<code>"inspectable"</code>), and <code>run</code> /{" "}
        <code>dev</code> pass <code>LAUFEY_INSPECTABLE</code> on denext&apos;s runtime.
      </p>

      <h2 id="desktop-extensions">Your own native extensions</h2>
      <p>
        When a built-in is not enough, write an extension: TypeScript that runs in the Deno process,
        with FFI (<code>Deno.dlopen</code>{" "}
        of a C-ABI library) or a sidecar binary when it needs native code. Each method declares
        Standard Schemas for its input and output; the runtime validates the page's arguments before
        the handler runs and strips the result after it. List it in{" "}
        <code>desktop.capabilities.extensions</code>, then call it from the page through{" "}
        <code>denext/desktop/client</code>. The page half (<code>desktopExtension</code>,{" "}
        <code>onDesktopEvent</code>) is in <code>denext/desktop/client</code>;{" "}
        <code>defineDesktopExtension</code> is exported from{" "}
        <code>denext/desktop</code>. A relative path (<code>
          "./desktop/extensions/scanner.ts"
        </code>) is resolved from the folder of the entry that calls{" "}
        <code>resolveDesktopCapabilities</code> (the project root for{" "}
        <code>desktop.ts</code>, which packaging compiles; <code>app/</code> for{" "}
        <code>denext desktop run --entry app/desktop.ts</code>), and that is the file embedded. A
        path that leaves the project (<code>"../shared/scanner.ts"</code>) is embedded as well:
        packaging takes the file the path names, wherever it is, so keep what the app should carry
        inside the project:
      </p>
      <Code lang="tsx">
        {`// desktop/extensions/scanner.ts: runs in the Deno process only
import { defineDesktopExtension } from "denext/desktop";
import { z } from "zod";
export default defineDesktopExtension({
  name: "scanner",
  events: ["attached"],
  methods: {
    listDevices: {
      input: z.object({ kind: z.string().optional() }),
      output: z.array(z.string()),
      permissions: { ffi: ["./native/libscanner.dylib"] }, // documents it; grant it below
      // args are validated by input but typed unknown here (the page is typed from the schemas)
      handler: (args) => listDevices((args as { kind?: string }).kind), // FFI, a sidecar, or Deno
    },
  },
});

// a "use client" component
import { desktopExtension, isDesktopBridgeError, onDesktopEvent } from "denext/desktop/client";
import type scanner from "../desktop/extensions/scanner.ts";

const scan = desktopExtension<typeof scanner>("scanner");
const devices = await scan.listDevices({ kind: "usb" }); // string[], typed from the schemas
const stop = onDesktopEvent<{ id: string }>("scanner", "attached", ({ id }) => refresh(id));
// Off desktop (the web, iOS, Android) a call rejects without a request:
// isDesktopBridgeError(err) && err.code === "unavailable"`}
      </Code>
      <p>
        Add <code>"denext/desktop/client"</code> to your <code>deno.json</code> imports next to{" "}
        <code>denext/mobile</code>. A call rejects with a <code>DesktopBridgeError</code> whose{" "}
        <code>code</code> is <code>unavailable</code> (not a desktop window, or not enabled),{" "}
        <code>forbidden</code> (the gate refused it), <code>validation</code>, <code>timeout</code>
        {" "}
        (30 s by default; pass <code>{"{ timeoutMs }"}</code>), <code>too_large</code>{" "}
        (a request over 4 MiB), or the extension's own code (throw a <code>DesktopCapError</code>
        {" "}
        from <code>denext/desktop</code> with a code and a safe message). A method's{" "}
        <code>permissions</code>{" "}
        document what it needs, but the package scripts derive flags from the built-in catalog only:
        grant an extension&apos;s permissions in <code>desktop.extraPermissions</code>{" "}
        (the same keys: <code>read</code>, <code>write</code>, <code>net</code>, <code>env</code>,
        {" "}
        <code>sys</code>, <code>run</code>, <code>ffi</code>; <code>"*"</code>{" "}
        bakes the unscoped flag; each entry is one value, so an entry with a comma, an empty one or
        a URL as a host is refused, by config validation and again by the package scripts). The
        scripts union it into the flags they bake, and <code>--regenerate-scripts</code>{" "}
        keeps it because it lives in the config, not in the script. Events that fire before a
        handler subscribes (a notification click that launched the app, a deep link) are kept by the
        runtime and delivered to the first subscriber.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
desktop: {
  capabilities: { extensions: ["./desktop/extensions/scanner.ts"] },
  extraPermissions: { ffi: ["./native/libscanner.dylib"] }, // baked into the package
},`}
      </Code>

      <h3 id="desktop-extension-caller">Who called: ctx.caller</h3>
      <p>
        Every handler gets <code>ctx.caller</code>: <code>origin</code>{" "}
        (the calling window&apos;s origin: the app origin, or the loopback origin under the stock
        runtime), <code>frame</code> (<code>kind</code> <code>"main"</code> for the top-level page,
        {" "}
        <code>"sub"</code> for a frame inside it, or <code>"unknown"</code>; <code>origin</code>
        {" "}
        the frame&apos;s own; <code>verified</code>) and <code>window</code> (the window id, as{" "}
        <code>ctx.windowId</code>). A privileged method can refuse anything but the main frame. The
        frame is <code>verified</code>{" "}
        when the runtime marks each request with it (one that publishes{" "}
        <code>Deno.desktop.marksFrames</code>); otherwise it is what the page reported, which a
        same-origin frame holding the token could misstate. The runtime marks frames only where the
        engine says which frame made a request: CEF, and macOS&apos;s WKWebView where WebKit reports
        the frame. WebView2 (Windows) and WebKitGTK (Linux) don&apos;t, so there, and everywhere on
        a runtime without <code>marksFrames</code>, <code>verified</code> is always{" "}
        <code>false</code>{" "}
        and a check that requires it refuses every call. Refuse a verified subframe, and where the
        frame is unverified fall back to the page&apos;s report:
      </p>
      <Code lang="ts">
        {`wipe: {
  handler: (_args, ctx) => {
    const frame = ctx.caller?.frame;
    // Verified: the runtime said which frame called. Unverified (WebView2, WebKitGTK, a runtime
    // without marksFrames): the page's own report, so refuse what it says is a subframe.
    const subframe = frame?.verified ? frame.kind !== "main" : frame?.kind === "sub";
    if (subframe) {
      throw new DesktopCapError("forbidden", "only the app's own page may wipe", { status: 403 });
    }
    return wipeEverything();
  },
},`}
      </Code>
      <p>
        Where a method must never answer an unverified caller, require <code>verified</code>{" "}
        and build with <code>desktop.backend: "cef"</code>{" "}
        (CEF marks frames on every OS), or decide per platform with <code>Deno.build.os</code>.
      </p>

      <h3 id="desktop-extension-events">Events no page call started</h3>
      <p>
        A method&apos;s <code>ctx.emit(event, data)</code>{" "}
        lives as long as its call. For work the extension or <code>desktop.ts</code>{" "}
        starts on its own (a long job a tray item started, a file watcher), give the extension a
        {" "}
        <code>setup(host)</code>: it runs once when the app starts, before any page can call, and
        {" "}
        <code>host.emit(event, data)</code>{" "}
        streams to the page with no call in flight. Both emits are limited to the capability&apos;s
        declared <code>events</code>, and both keep an event until the page subscribes, like{" "}
        <code>runDesktop</code>&apos;s <code>emit(cap, event, data)</code>. Pass{" "}
        <code>{'{ window: "panel" }'}</code>{" "}
        (a window id) as a third argument to reach one window instead of every one, and{" "}
        <code>{"{ retain: false }"}</code>{" "}
        for a one-shot action that a page loaded later must not receive
        (<a href="#desktop-event-retain">above</a>).
      </p>
      <Code lang="ts">
        {`// desktop/extensions/jobs.ts
import { defineDesktopExtension, type DesktopExtensionHost } from "denext/desktop";
let host: DesktopExtensionHost | undefined;
export function reportProgress(percent: number) {
  host?.emit("progress", { percent }); // from desktop.ts, a tray item, a timer
}
export default defineDesktopExtension({
  name: "jobs",
  events: ["progress"],
  setup: (h) => (host = h),
  methods: {},
});

// a "use client" component
onDesktopEvent<{ percent: number }>("jobs", "progress", ({ percent }) => setPercent(percent));`}
      </Code>

      <h3 id="desktop-owned-resources">Resources a window owns: PTYs, watchers, subprocesses</h3>
      <p>
        An extension that keeps something alive for one window (a terminal&apos;s PTY, a file
        watcher, a subprocess) registers it in <code>createOwnedResources()</code> from{" "}
        <code>denext/desktop</code>, connected from <code>setup(host)</code>.{" "}
        <code>sessions.emit(id, event, data)</code>{" "}
        sends to the resource&apos;s owner window only, never to every window, as{" "}
        <code>{"{ id, data }"}</code> (an unknown id is a no-op that returns{" "}
        <code>false</code>). When the owner closes, the default{" "}
        <code>onOwnerClosed: "dispose"</code> disposes its resources. <code>"detach"</code>{" "}
        keeps them alive with no owner and remembers the window&apos;s{" "}
        <code>key</code>: a window reopened with that key finds them with{" "}
        <code>sessions.ownedBy(key)</code> and takes one over with{" "}
        <code>sessions.attach(id, ctx.windowId)</code>, which returns what it emitted meanwhile. Use
        {" "}
        <code>"detach"</code> only with{" "}
        <code>replay</code>, and give the user a way to end a detached resource (<code>
          sessions.detached()
        </code>{" "}
        lists them): it lives until <code>sessions.remove(id)</code>{" "}
        or the app quits. When the app quits, or a window closes because it is quitting, every
        resource is disposed whatever the policy; each <code>dispose</code> is awaited for at most
        {" "}
        <code>disposeTimeoutMs</code> (5 s), and a failure is logged without stopping the others.
      </p>
      <p>
        <code>replay: {"{ maxBytes }"}</code>{" "}
        keeps each resource&apos;s recent events, emitted while owned or detached, and{" "}
        <code>attach</code> returns them as <code>{"{ event, data }"}</code>{" "}
        entries, oldest first, so a page can tell a terminal&apos;s output from its{" "}
        <code>exit</code>. <code>replay.events</code>{" "}
        limits which events are kept (all of them by default); one left out is still sent to the
        owner. The buffer holds <code>maxBytes</code>{" "}
        of event data per resource, the event names not counted: a string counts its UTF-8 bytes, an
        {" "}
        <code>ArrayBuffer</code> or typed array its{" "}
        <code>byteLength</code>, anything else its JSON. The oldest whole chunks go first; one chunk
        larger than the whole buffer keeps its last <code>maxBytes</code>{" "}
        bytes when it is a string or bytes, and is dropped otherwise.
      </p>
      <p>
        <code>attach</code> also says what the replay lost: <code>dropped</code>{" "}
        is how many whole chunks were evicted, or were too large to keep, since the resource started
        (it only grows), and <code>truncated</code> is <code>true</code>{" "}
        when the oldest retained entry is one oversized chunk that was cut, so the replay starts
        mid-chunk. A page can show a &quot;history truncated&quot; marker from them. A resource with
        structured chunks (rows, objects) sets{" "}
        <code>replay.measure(chunk)</code>, the chunk&apos;s size in the unit of{" "}
        <code>maxBytes</code> (the byte length by default), and{" "}
        <code>replay.cut(chunk, keepBytes)</code> to keep a tail of a chunk over the budget; without
        {" "}
        <code>cut</code>{" "}
        an oversized structured chunk is dropped and counted, and a cut that is still over budget is
        dropped too.
      </p>
      <Code lang="ts">
        {`// desktop/extensions/terminal.ts: runs in the Deno process only
import { createOwnedResources, defineDesktopExtension } from "denext/desktop";
const sessions = createOwnedResources<Pty>({
  onOwnerClosed: "detach", // survive the window; "dispose" (the default) ends with it
  dispose: (pty) => pty.kill(),
  replay: { maxBytes: 256 * 1024, events: ["output", "exit"] }, // not "title"
});
export default defineDesktopExtension({
  name: "terminal",
  events: ["output", "exit", "title"],
  setup: (host) => sessions.connect(host),
  methods: {
    open: {
      handler: (_args, ctx) => {
        const id = crypto.randomUUID();
        const pty = spawnPty(); // your PTY
        sessions.add(id, pty, { owner: ctx.windowId });
        pty.onData((text) => sessions.emit(id, "output", text));
        pty.onExit((code) => sessions.emit(id, "exit", code));
        return id;
      },
    },
    // a window reopened with openWindow({ key: "terminal" }) restores its sessions
    restore: { handler: () => sessions.ownedBy("terminal") },
    resume: {
      handler: (args, ctx) => sessions.attach((args as { id: string }).id, ctx.windowId ?? "main"),
    },
  },
});

// a "use client" component: replay first, then the live events
const { replay } = await terminal.resume({ id });
for (const { event, data } of replay) event === "output" ? write(id, data) : showExit(id, data);
onDesktopEvent<{ id: string; data: string }>("terminal", "output", ({ id, data }) => write(id, data));`}
      </Code>

      <h3 id="desktop-picked-path">A picked file&apos;s path, for a host program</h3>
      <p>
        The <code>path</code> a pick returns to the page (<code>pickDocument</code>,{" "}
        <code>openFile</code>, <code>pickFolder</code>,{" "}
        <code>onFileDrop</code>) is for display: page script could send back any string, so an
        extension never trusts a path from the page. Send the pick&apos;s <code>handle</code>{" "}
        instead, and resolve it on the Deno side with <code>ctx.pickedPath(handle)</code>{" "}
        (also on the <code>setup</code>{" "}
        host): it returns the absolute path of a file or folder the user chose in a dialog, dropped
        on a window or opened with the app in this launch, and throws <code>forbidden</code>{" "}
        for anything else (a path, a made-up or expired handle). <code>{"{ write: true }"}</code>
        {" "}
        also refuses a read-only handle (an opened or dropped file). Keep the path in the Deno
        process; the page already has its display copy.
      </p>
      <Code lang="ts">
        {`// desktop/extensions/tools.ts
info: {
  handler: async (args, ctx) => {
    const input = ctx.pickedPath((args as { handle?: unknown }).handle); // forbidden unless picked
    const out = await new Deno.Command("qemu-img", { args: ["info", "--output=json", input] })
      .output();
    return JSON.parse(new TextDecoder().decode(out.stdout));
  },
},

// the page
const doc = await pickDocument();
if (doc?.handle) await tools.info({ handle: doc.handle });`}
      </Code>

      <h3 id="desktop-extension-secrets">An extension&apos;s own secrets</h3>
      <p>
        <code>ctx.secureStore</code> (and <code>host.secureStore</code> in <code>setup</code>), a
        {" "}
        <code>DesktopSecureStore</code> from <code>denext/desktop</code> (<code>get</code> /{" "}
        <code>set</code> /{" "}
        <code>delete</code>), keeps an extension&apos;s secrets in the OS credential store the
        pages&apos; <code>secureStore</code> uses, under a namespace of its own (<code>
          &lt;desktop.app.identifier&gt;/ext/&lt;name&gt;
        </code>): a page can&apos;t read or overwrite them, and the extension can&apos;t reach the
        pages&apos; items. It needs the <code>secure-store</code>{" "}
        capability; without it every call rejects <code>not_enabled</code>.
      </p>
      <Code lang="ts">
        {`// desktop/extensions/sync.ts
connect: {
  handler: async (_args, ctx) => {
    const token = (await ctx.secureStore.get("refresh-token")) ?? await signIn();
    await ctx.secureStore.set("refresh-token", token); // never sent to the page
    return { ok: true };
  },
},`}
      </Code>

      <h3 id="desktop-validate-input">Validate what the page sends</h3>
      <p>
        An extension runs with the app&apos;s permissions, so treat every argument as untrusted,
        whatever page you wrote. Declare an <code>input</code>{" "}
        schema that lists the keys a page may send and refuses the rest (Zod&apos;s{" "}
        <code>.strict()</code>, Valibot&apos;s{" "}
        <code>strictObject</code>), and never spread the page&apos;s object into a settings store.
        Settings that guard the machine (a program the app runs, a resource budget, a confirmation
        step) stay out of the page&apos;s reach, or within bounds the extension checks against the
        current value.{" "}
        <a href="https://github.com/Brainwires/denext/tree/main/examples/hangar">
          examples/hangar
        </a>
        &apos;s <code>setSettings</code>{" "}
        is a worked example: a page may not change the QEMU prefix, and may raise the RAM budget
        only to 90%.
      </p>
      <Code lang="ts">
        {`setSettings: {
  input: z.object({
    libraryRoot: z.string().startsWith("/").optional(),
    ramBudgetPercent: z.number().int().min(10).max(90).optional(), // the file may go higher
  }).strict(), // an unknown key is a validation error, not silently kept
  handler: (args) => saveSettings(args as PageSettings),
},`}
      </Code>

      <h3 id="desktop-main-thread">Native code on the UI thread</h3>
      <p>
        AppKit, Win32 windows and GTK objects belong to the app's UI thread, and a handler runs on
        the JavaScript thread. <code>ctx.runOnMainThread(fn, context?)</code> calls a C function
        {" "}
        <code>void* fn(void* context)</code> (a <code>Deno.UnsafeFnPointer</code>, a{" "}
        <code>Deno.UnsafeCallback</code>, or a pointer from{" "}
        <code>dlsym</code>) on the UI thread, queued behind the UI work already posted, and resolves
        with its pointer-sized return value as a <code>bigint</code> (the pointer&apos;s type is
        {" "}
        <code>DesktopMainThreadFn</code>, from{" "}
        <code>denext/desktop</code>). It is FFI, so it is full trust: grant <code>ffi</code> in{" "}
        <code>desktop.extraPermissions</code>, and a wrong pointer or signature crashes the app. A
        {" "}
        <code>Deno.UnsafeCallback</code>{" "}
        runs on the JavaScript thread while the UI thread waits for it, so it must not wait for the
        UI thread itself. Once the app is quitting it rejects without calling <code>fn</code>.
      </p>
      <Code lang="ts">
        {`// desktop/extensions/dock.ts: runs in the Deno process only (macOS)
import { defineDesktopExtension } from "denext/desktop";
const c = (s: string) => new TextEncoder().encode(s + "\\0");
const dl = Deno.dlopen("/usr/lib/libSystem.B.dylib", {
  dlopen: { parameters: ["buffer", "i32"], result: "pointer" },
  dlsym: { parameters: ["pointer", "buffer"], result: "pointer" },
});
// void* dock_refresh(void* context) touches AppKit, so it must run on the UI thread
const lib = dl.symbols.dlopen(c("/path/to/libdock.dylib"), 2 /* RTLD_NOW */);
const refresh = dl.symbols.dlsym(lib, c("dock_refresh"))!;
export default defineDesktopExtension({
  name: "dock",
  methods: {
    refresh: { handler: async (_args, ctx) => String(await ctx.runOnMainThread(refresh)) },
  },
});`}
      </Code>

      <h3 id="desktop-node-api">Node-API addons</h3>
      <p>
        An extension can also load a Node-API addon: an npm package that ships a prebuilt{" "}
        <code>.node</code>{" "}
        per platform (the napi-rs and node-gyp-build packages: database drivers, hashing, image
        codecs). It loads in the packaged app on macOS, Windows and Linux under denext&apos;s pinned
        runtime, which on Windows gives the app&apos;s executable the <code>napi_*</code>{" "}
        exports an addon looks for there. Import it in the extension (never in the page), and grant
        {" "}
        <code>ffi: ["*"]</code> in{" "}
        <code>desktop.extraPermissions</code>: the packaged app loads the addon from its embedded
        file system, whose path cannot be named at package time, so a path-scoped{" "}
        <code>--allow-ffi</code> never matches it.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
desktop: {
  capabilities: { extensions: ["./desktop/hash.ts"] },
  extraPermissions: { ffi: ["*"] }, // the package scripts bake --allow-ffi
},

// desktop/hash.ts: runs in the Deno process only
import { defineDesktopExtension } from "denext/desktop";
import { crc32 } from "@node-rs/crc32"; // deno.json: "npm:@node-rs/crc32@1.10.8"
export default defineDesktopExtension({
  name: "hash",
  methods: { crc32: { handler: (args) => crc32(String((args as { text?: unknown }).text)) } },
});`}
      </Code>
      <p>
        Package on each target OS: Deno resolves the host&apos;s prebuilt binary from the
        package&apos;s per-platform dependencies, and the package script embeds it.{" "}
        <a href="https://github.com/Brainwires/denext/tree/main/examples/desktop-kitchen-sink">
          examples/desktop-kitchen-sink
        </a>{" "}
        loads <code>@node-rs/crc32</code>{" "}
        this way, and its window test checks it on all three OSes along with every other capability.
      </p>

      <h3 id="desktop-bundled-libraries">Bundled native libraries</h3>
      <p>
        An app that loads its own native library with <code>Deno.dlopen</code> (a Rust{" "}
        <code>cdylib</code>, a C library) lists it in{" "}
        <code>desktop.bundle.libraries</code>, with one build per target. The package scripts copy
        the build for the target they package into the bundle, and{" "}
        <code>bundledLibraryPath(name)</code> from <code>denext/desktop</code>{" "}
        returns where the running app has it, or <code>null</code>{" "}
        when this build has none for the host. In <code>denext desktop run</code> / <code>dev</code>
        {" "}
        it returns the project&apos;s own file for the host OS and architecture, so the same code
        works before packaging.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
desktop: {
  bundle: {
    libraries: [
      // {os} darwin | linux | windows, {arch} arm64 | x64, {ext} dylib | so | dll,
      // {target} the Rust triple (aarch64-apple-darwin, x86_64-unknown-linux-gnu, …)
      "native/{target}/libaudio_ffi.{ext}", // name: "audio_ffi"
      { path: "native/{os}-{arch}/libvad.{ext}", optional: true }, // skipped where missing
      // an explicit per-target map: a target with no entry ships without it
      { name: "audio", files: { "darwin-arm64": "native/mac/libaudio.dylib", "linux-x64": "native/linux/libaudio.so" } },
    ],
  },
  extraPermissions: { ffi: ["*"] }, // Deno.dlopen needs --allow-ffi (see below)
},

// desktop.ts, or an extension module: the backend, never the page
import { bundledLibraryPath } from "denext/desktop";
const path = bundledLibraryPath("audio_ffi");
const audio = path ? Deno.dlopen(path, { level: { parameters: [], result: "f32" } }) : null;`}
      </Code>
      <ul>
        <li>
          <strong>Entries.</strong> A path pattern (a string, or{" "}
          <code>{"{ path, name?, optional? }"}</code>) or{" "}
          <code>{"{ name, files, optional? }"}</code>. A pattern&apos;s name is its file name
          without the <code>lib</code>{" "}
          prefix and the extension. Paths are relative to the project, with no <code>..</code> and
          {" "}
          <code>/</code> separators, and each names a <code>.dylib</code>, <code>.so</code>{" "}
          (or a versioned <code>.so.N</code>) or{" "}
          <code>.dll</code>; names, and the file names bundled for one target, are unique. A missing
          file fails packaging for that target, naming the path it looked for, unless the entry is
          {" "}
          <code>optional</code>.
        </li>
        <li>
          <strong>Where they land.</strong> <code>Contents/Frameworks/</code> in the macOS{" "}
          <code>.app</code> (so a library that links another bundled one by <code>@rpath</code> or
          {" "}
          <code>@executable_path/../Frameworks</code> finds it; install names are not rewritten),
          {" "}
          <code>lib/</code> beside the executable in the Linux bundle, and beside the{" "}
          <code>.exe</code> on Windows. Every installer is built from the bundle, so the{" "}
          <code>.dmg</code>, <code>.pkg</code>, <code>.tar.gz</code>, <code>.deb</code>,{" "}
          <code>.rpm</code>, AppImage, <code>.msi</code> and <code>.zip</code>{" "}
          carry them. A library may not take the name of a file the bundle already has.
        </li>
        <li>
          <strong>Signing.</strong>{" "}
          On macOS each library is signed with the app&apos;s identity (the Hardened Runtime and a
          secure timestamp when the app has an identity) before the bundle itself, so the
          bundle&apos;s seal covers it and library validation passes without{" "}
          <code>disable-library-validation</code>. On Windows the package script Authenticode-signs
          every PE file in the bundle, the libraries included.
        </li>
        <li>
          <strong>Universal macOS builds.</strong> <code>--arch universal</code>{" "}
          lipo-merges a library both arches have, keeps one that is already universal (the same file
          for both) as it is, and carries one built for one arch alone (where{" "}
          <code>bundledLibraryPath</code> returns <code>null</code> on the other).
        </li>
        <li>
          <strong>Permissions.</strong> <code>Deno.dlopen</code> needs{" "}
          <code>--allow-ffi</code>, and a baked grant can name only paths known when the app is
          packaged: where it gets installed is not (a <code>.deb</code> or <code>.rpm</code>{" "}
          installs it under{" "}
          <code>/usr/lib/&lt;package&gt;/lib/</code>, but a tarball, an AppImage or a dragged{" "}
          <code>.app</code> can be anywhere). So grant <code>ffi: ["*"]</code> in{" "}
          <code>desktop.extraPermissions</code>; the package run, <code>denext desktop run</code> /
          {" "}
          <code>dev</code> and <code>denext desktop doctor</code> say so when the grant is missing.
          {" "}
          <code>bundledLibraryPath</code> reads no file (the table comes from{" "}
          <code>.deno-desktop/config.json</code>, which the generated <code>desktop.ts</code>{" "}
          imports), so it works under <code>desktop.permissions: "strict"</code>{" "}
          too, and loading a library needs no read grant.
        </li>
      </ul>

      <h3 id="desktop-bundled-executables">Bundled native executables</h3>
      <p>
        An app that ships helper CLI binaries or native executables alongside the app lists them in
        {" "}
        <code>desktop.bundle.executables</code> (same target pattern / explicit target-map shape as
        {" "}
        <code>desktop.bundle.libraries</code>, using <code>{"{exe}"}</code> for <code>.exe</code>
        {" "}
        on Windows and empty on POSIX). Packaging copies them into the OS bundle (macOS{" "}
        <code>Contents/MacOS/</code>, Linux <code>bin/</code>, beside the <code>.exe</code>{" "}
        on Windows), preserves executable permissions, and signs them alongside the app;{" "}
        <code>bundledExecutablePath(name)</code> from <code>denext/desktop</code>{" "}
        resolves the path at runtime (or the project&apos;s own file in{" "}
        <code>denext desktop run</code> / <code>dev</code>).
      </p>

      <h2 id="desktop-sidecars">Sidecars: a backend next to the window</h2>
      <p>
        An Electron app often spawns its own server and talks to it from the window. A denext
        desktop app declares such a backend in <code>desktop.sidecars</code> (or{" "}
        <code>runDesktop({"{ sidecars }"})</code>), and the runtime runs and supervises it: a
        loopback port, a readiness check, restarts with backoff after a crash, a graceful stop, and
        an end with the app however the app ends.
      </p>
      <ul>
        <li>
          <code>run: {"{ module }"}</code> runs a module{" "}
          <strong>inside the app&apos;s own Deno runtime</strong>, in a dedicated worker with Node
          compatibility. No second binary ships (a Deno CLI would add about 100 MB), and the worker
          cannot outlive the app. The module is relative to the folder of the entry that calls{" "}
          <code>runDesktop</code> (the project root for <code>desktop.ts</code>; <code>app/</code>
          {" "}
          for <code>denext desktop run --entry app/desktop.ts</code>). A Node backend names its{" "}
          <code>nodeModules</code> (both relative to the project): the package scripts and{" "}
          <code>denext desktop run</code> bundle it into{" "}
          <code>.deno-desktop/sidecars/&lt;name&gt;/</code>{" "}
          beside that entry (every npm import inlined) and embed the folder in the app. The packages
          it loads with <code>require</code>{" "}
          at run time (those that carry a native addon, with only the target OS&apos;s prebuilds,
          and those listed in{" "}
          <code>external</code>) travel as one archive beside it and are unpacked into the
          app&apos;s cache folder on the sidecar&apos;s first start, once per version, where the
          backend&apos;s own <code>createRequire(import.meta.url)</code> finds them too.{" "}
          <code>node:sea</code> answers <code>isSea() === false</code>. Packages listed in{" "}
          <code>exclude</code> (names, or globs whose <code>*</code> stays within one name segment:
          {" "}
          <code>"@anthropic-ai/claude-code-*"</code>) are neither inlined nor copied, and need not
          be installed: a dependency the app must not ship, such as an SDK&apos;s per-platform
          binary package. At run time <code>require()</code> or <code>import()</code> of one throws
          {" "}
          <code>MODULE_NOT_FOUND</code> (what an optional dependency&apos;s{" "}
          <code>try {"{ require(…) }"}</code>{" "}
          expects), and a static import binds a stand-in that throws the same error only when it is
          used, so the backend starts and fails only on the path that needs the package. A copied
          package&apos;s dependency that matches stays behind too. A name both in{" "}
          <code>external</code> and <code>exclude</code> is a config error.
          <br />
          Each architecture a package script builds gets its own bundle (<code>--arch both</code>
          {" "}
          on Linux and Windows, each half of a macOS{" "}
          <code>universal</code>): it keeps only that architecture&apos;s{" "}
          <code>prebuilds/&lt;platform&gt;-&lt;arch&gt;/</code> (node-gyp-build&apos;s{" "}
          <code>darwin-x64+arm64</code> for either) and the per-platform packages whose npm{" "}
          <code>os</code> and <code>cpu</code>{" "}
          allow it (<code>@scope/pkg-darwin-arm64</code>), and warns about a copied{" "}
          <code>.node</code>{" "}
          built for another architecture (an addon compiled on the build machine into{" "}
          <code>build/Release</code>) or a per-platform optional dependency npm did not install. For
          those, <code>archDirs</code> names a <code>node_modules</code>{" "}
          built for a target, whose packages are copied in place of{" "}
          <code>nodeModules</code>&apos; ones: keys <code>"&lt;os&gt;-&lt;arch&gt;"</code>{" "}
          (<code>"darwin-x86_64"</code>, <code>"linux-arm64"</code>) or{" "}
          <code>"&lt;arch&gt;"</code>, relative to the project. <code>denext desktop run</code> and
          {" "}
          <code>dev</code> keep every architecture&apos;s.
        </li>
        <li>
          <code>run: {"{ exec }"}</code> spawns a program: an absolute path, a name on{" "}
          <code>PATH</code>, or a file of the project (<code>"./bin/server"</code>), relative to the
          folder of the entry that calls <code>runDesktop</code> (the project root for{" "}
          <code>desktop.ts</code>, which packaging compiles;{" "}
          <code>denext desktop run --entry app/desktop.ts</code> reads it from{" "}
          <code>app/</code>), which is embedded and run from a copy in the app&apos;s cache folder (
          <code>sidecars/&lt;name&gt;/&lt;file&gt;</code>). A path that leaves the project (
          <code>"../tools/server"</code>, and likewise a{" "}
          <code>run.module</code>) embeds that file too, wherever it is: packaging does not confine
          it to the project. Such a program is baked an unscoped <code>--allow-run</code>{" "}
          and a broad{" "}
          <code>--allow-write</code>, since the copy&apos;s path is only known on the user&apos;s
          machine (under denext&apos;s Deno Desktop runtime, in an app with{" "}
          <code>desktop.app.identifier</code>, the write is scoped to the app&apos;s cache folder,
          {" "}
          <code>$DENO_DESKTOP_CACHE</code>). The run grant stays unscoped: Deno denies writes to
          every <code>--allow-run</code>{" "}
          path, so a run grant on the copy would leave the app unable to write it. Under
          denext&apos;s runtime (the same app) the program&apos;s SHA-256, taken at packaging, is
          baked into the run grant, and the runtime keeps the file itself: it writes it from the
          binary to{" "}
          <code>sidecars/&lt;name&gt;/&lt;sha256&gt;/&lt;file&gt;</code>, denies that folder to the
          app&apos;s writes (no write grant is baked for it) and checks the hash at every spawn, in
          the spawn itself, so <code>new Deno.Command(path)</code>{" "}
          in the app gets the same answer. A file that differs is refused with{" "}
          <code>NotCapable</code>{" "}
          and removed, and the next start (the supervisor&apos;s restart) writes it again. A limit
          stays on macOS and Linux: another program of the same user that changes the file in the
          microseconds between the check and the exec can run for a moment before the runtime sees
          it and kills the child (<code>outputSync()</code>{" "}
          has no such kill). On Linux that check compares the file&apos;s timestamps, which ext4
          keeps to a coarse clock (a 1 ms tick on a 1000 Hz kernel, measured on Linux 6.8; kernels
          with multigrain timestamps, 6.13 and later, refine a timestamp that has been read), so a
          rewrite of the same length with the mode put back, inside the tick after the file last
          changed, goes unseen; such a program must already be able to write the file, which the
          app&apos;s own code can&apos;t. On Windows the file is locked for the spawn. Code holding
          unscoped <code>--allow-read</code> and <code>--allow-write</code>{" "}
          could put a symlink where a folder above the program&apos;s will be before the runtime
          first writes it and race the spawn the same way, but such an app can change what the
          user&apos;s own programs run anyway. The hash covers that one file, not what the program
          loads or runs in turn. The program gets the sidecar&apos;s variables, and one JSON line on
          stdin (
          <code>{'{"name","port","bootstrap","secrets"}'}</code>); stdin then stays open for as long
          as the app runs, so a program that exits on end-of-file never outlives it. With{" "}
          <code>run: {"{ exec, bootstrapFd: 3 }"}</code>{" "}
          (3 to 9) the line goes to that file descriptor instead, a pipe written once and then
          closed, as an Electron app hands its backend{" "}
          <code>--bootstrap-fd 3</code>; stdin then carries nothing but still stays open.{" "}
          <code>Deno.Command</code>{" "}
          passes no descriptor beyond stdin, stdout and stderr, so such a program is spawned through
          {" "}
          <code>node:child_process</code> (its <code>stdio</code> array), under the same{" "}
          <code>--allow-run</code>{" "}
          grant. On Windows the pipe is passed the way Node passes extra stdio, which a Node or
          libuv program reads as that descriptor; any other program there should read stdin.
        </li>
        <li>
          <code>run: {'{ module, mode: "worker" }'}</code>{" "}
          runs a TypeScript or JavaScript module in-process as a Deno module <code>Worker</code>
          {" "}
          instead of spawning a child OS process (ideal for lightweight local background workers or
          embedded services without subprocess overhead). The host delivers the bootstrap payload
          over structured <code>postMessage</code> (never env or argv), and enforces fail-closed
          {" "}
          <code>Worker.deno.permissions</code> scoping (<code>strictPermissions</code> defaults to
          {" "}
          <code>true</code>, omitted <code>permissions.read</code> defaults to{" "}
          <code>false</code>, and wildcard <code>netListen: [&quot;*&quot;]</code>{" "}
          without outbound wildcard net is refused). Inside the worker, import{" "}
          <code>onWorkerSidecarBootstrap</code> or <code>readWorkerSidecarBootstrap</code> from{" "}
          <code>denext/desktop/sidecar-worker</code>{" "}
          to receive the port, secrets and lifecycle hooks (<code>control.ready()</code> and{" "}
          <code>control.onStop()</code>). Note that <code>mode: &quot;worker&quot;</code>{" "}
          cannot be combined with <code>nodeModules</code>{" "}
          (use the default subprocess mode for native Node-API addons).
        </li>
      </ul>
      <Code lang="ts">
        {`// sidecar/indexer.ts (run: { module: "./sidecar/indexer.ts", mode: "worker" })
import { onWorkerSidecarBootstrap } from "denext/desktop/sidecar-worker";

onWorkerSidecarBootstrap(async (boot, control) => {
  const server = Deno.serve({ hostname: "127.0.0.1", port: boot.port }, handleRequest);
  control.ready();
  control.onStop(() => server.shutdown());
});`}
      </Code>
      <Code lang="ts">
        {`// denext.config.ts
spa: { proxy: { target: "http://127.0.0.1:3773", prefixes: ["/api", "/ws"] } },
desktop: {
  sidecars: [{
    name: "server",
    run: {
      module: "apps/server/dist/main.mjs",
      nodeModules: "apps/server/node_modules",
      external: ["playwright-core"], // loaded with require() at run time, or reads its own files
      exclude: ["@anthropic-ai/claude-code-*"], // never shipped: not bundled, not copied
    },
    args: ["--port", "{port}"],
    env: { MODE: "desktop" },
    port: "auto",                    // a free loopback port per launch, kept across restarts
    secrets: { TOKEN: "$random" },   // never in env or argv; 32 random bytes per launch
    expose: { token: "$secret:TOKEN" }, // what sidecarInfo() hands the page
    ready: { http: "/health", timeoutMs: 30_000 },
    restart: { on: "crash", backoffMs: 500, maxAttempts: 5, resetAfterMs: 30_000 },
    shutdown: { graceMs: 5_000 },
    logs: "both",                    // the app's stderr and <app data>/logs/sidecar-server.log
    proxy: true,                     // spa.proxy now forwards to this sidecar's port
    permissions: { ffi: ["*"], run: ["git"], net: ["api.example.com"] },
  }],
},`}
      </Code>
      <p>
        <code>
          denext desktop add sidecar --name server --entry apps/server/dist/main.mjs --node-modules
          apps/server/node_modules [--ready /health] [--proxy]
        </code>{" "}
        writes such an entry (with <code>permissions.ffi</code> when the <code>node_modules</code>
        {" "}
        holds a native addon); <code>--exec &lt;program&gt;</code> declares a program instead.
      </p>
      <p>
        The archive of copied packages is data to <code>codesign</code>, <code>notarytool</code> and
        {" "}
        <code>signtool</code>: nothing inside it is signed or checked when the app is. So the
        package scripts sign the native code in it before it is archived, with the credentials that
        sign the app. For a macOS package with{" "}
        <code>DENEXT_CODESIGN_IDENTITY</code>, every Mach-O file in the copied packages (found by
        its header, whatever its name: <code>pty.node</code>, <code>spawn-helper</code>, a prebuilt
        {" "}
        <code>.dylib</code>; a universal file in every slice) and every code bundle there is signed
        innermost first with that identity, the Hardened Runtime and a secure timestamp, keeping the
        entitlements it already carries, then verified. The unpacked addons then load as the app
        team&apos;s own code, even when <code>DENEXT_ENTITLEMENTS</code> turns{" "}
        <code>disable-library-validation</code>{" "}
        off. Without an identity, code that carries no signature at all is signed ad-hoc (Apple
        silicon runs no unsigned code) and a vendor&apos;s signature is kept. For a Windows package
        with <code>DENEXT_WINDOWS_CERT</code> (or{" "}
        <code>DENEXT_WINDOWS_CERT_THUMBPRINT</code>) and no{" "}
        <code>--no-sign</code>, every PE file there (<code>.node</code>, <code>.dll</code>,{" "}
        <code>.exe</code>) is Authenticode-signed like the bundle&apos;s own.{" "}
        <code>denext desktop run</code> and <code>dev</code>{" "}
        leave them as installed, and each architecture&apos;s bundle is signed on its own. The
        packages copied are the ones installed in <code>nodeModules</code> (or a target&apos;s{" "}
        <code>archDirs</code>): give every architecture its addons as prebuilds or through{" "}
        <code>archDirs</code>.
      </p>
      <Code lang="ts">
        {`// node-pty compiled on an arm64 Mac, and again for x86_64 into vendor/x64
sidecars: [{
  name: "pty",
  run: {
    module: "server/main.mjs",
    nodeModules: "server/node_modules",
    archDirs: { "darwin-x86_64": "vendor/x64/node_modules" },
  },
  permissions: { ffi: ["*"] },
}],

// a program that reads its bootstrap from fd 3 (Electron's --bootstrap-fd 3)
sidecars: [{
  name: "server",
  run: { exec: "./bin/server", bootstrapFd: 3 },
  args: ["--bootstrap-fd", "3", "--port", "{port}"],
  port: "auto",
  secrets: { TOKEN: "$random" },
  bootstrap: { mode: "desktop" },
}]

// in the program (Node): one JSON line, then end of file
import { readFileSync } from "node:fs";
const { port, bootstrap, secrets } = JSON.parse(readFileSync(3, "utf8"));

// or, without bootstrapFd, the first line of stdin (keep reading it: its end is the app's)
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
const hello = JSON.parse(await new Promise((r) => lines.once("line", r)));
lines.on("close", () => process.exit(0));`}
      </Code>
      <p>
        An <code>"auto"</code>{" "}
        port is picked by binding a free loopback port and releasing it, so another process can take
        it before the sidecar binds it. A start that ends before it is ready while another process
        holds the port starts again at once on a fresh port (up to 3 times, outside{" "}
        <code>restart</code>); the <code>spa.proxy</code> target, <code>sidecarInfo()</code>{" "}
        and the status follow the new port.
      </p>
      <p>
        Inside a module sidecar, <code>process.argv.slice(2)</code> is its <code>args</code>,{" "}
        <code>process.env</code> holds its <code>env</code> and the port (<code>PORT</code>, or{" "}
        <code>portEnv</code>) in its own copy (the app&apos;s environment is unchanged), and{" "}
        <code>globalThis.denextSidecar</code> carries <code>name</code>, <code>port</code>,{" "}
        <code>bootstrap</code> (what an Electron app passes on an extra file descriptor),{" "}
        <code>secrets</code>, <code>ready()</code> (for{" "}
        <code>ready: {"{ signal: true }"}</code>) and <code>onShutdown(fn)</code>{" "}
        (run, with the process&apos;s <code>SIGTERM</code>{" "}
        listeners, when it is stopped). It is imported, not run as the main module, so{" "}
        <code>import.meta.main</code> is{" "}
        <code>false</code>: start the server unconditionally, or when{" "}
        <code>globalThis.denextSidecar</code> is set. An uncaught error, <code>process.exit()</code>
        {" "}
        and a hang end or are ended in the worker only; a V8 out-of-memory abort and a crash inside
        a native addon end the whole app (they would in Electron&apos;s main process too: give such
        a backend a separate program).
      </p>
      <h3 id="desktop-sidecars-children">A child of the sidecar: its own module as a process</h3>
      <p>
        A backend often starts itself again with a subcommand: a server that launches an MCP stdio
        bridge or an agent by re-running its own entry (an Electron app does{" "}
        <code>spawn(process.execPath, [script, "mcp-bridge"])</code> with{" "}
        <code>ELECTRON_RUN_AS_NODE</code>). In a module sidecar <code>process.execPath</code>{" "}
        is the app, so <code>globalThis.denextSidecar</code> starts the child for it:
      </p>
      <Code lang="ts">
        {`// apps/server/main.mjs, the module of the "server" sidecar
const sc = globalThis.denextSidecar;
if (sc.child) {
  runBridge(process.argv.slice(2)); // ["mcp-bridge", "--stdio"]: stdin / stdout are the child's
} else {
  startServer(sc.port);
}

// in the server: a node:child_process child, stdin / stdout / stderr piped
const bridge = sc.spawnSelf(["mcp-bridge", "--stdio"], { env: { ...process.env, LOG: "1" } });
bridge.stdout.on("data", onMessage);
bridge.on("close", (code) => console.log("bridge exited", code));

// or your own spawn (it must keep the "ipc" channel):
const { command, args, env, stdio } = sc.childCommand(["mcp-bridge"]);
spawn(command, args, { env: { ...process.env, ...env }, stdio });`}
      </Code>
      <ul>
        <li>
          The child is the app&apos;s own executable run again as{" "}
          <code>&lt;app&gt; run &lt;desktop.ts&gt; …args</code>{" "}
          with an IPC channel, which Deno Desktop runs as a headless worker: no window, no web
          engine and no single-instance check. denext&apos;s pinned runtime admits such a launch
          only for its own parent (a per-launch token it hands the app&apos;s forks that have an IPC
          channel) and only for a module the app embeds. The entry&apos;s <code>runDesktop</code>
          {" "}
          sees <code>DENEXT_SIDECAR_CHILD</code>{" "}
          first, removes it, and runs the sidecar&apos;s module instead of a window:{" "}
          <code>process.argv.slice(2)</code> is <code>args</code>, <code>denextSidecar.child</code>
          {" "}
          is <code>true</code>{" "}
          (no port, bootstrap or secrets: pass what the child needs on its stdin), and the process
          ends with the module&apos;s exit code once its work is done (
          <code>process.exitCode</code>,{" "}
          <code>process.exit(n)</code>, or 1 after an uncaught error). A bundled Node backend loads
          its unpacked packages in the child too.
        </li>
        <li>
          <code>runDesktop</code> then resolves with <code>sidecarChild</code>{" "}
          set to the sidecar&apos;s name and no window: code after it in <code>desktop.ts</code>
          {" "}
          runs in the child too, so guard it with <code>if (!app.sidecarChild)</code>.
        </li>
        <li>
          The child has the app&apos;s baked permissions, nothing more, and opens no listener. It
          needs no{" "}
          <code>permissions.run</code>: denext&apos;s pinned runtime authorizes a fork of its own
          executable that has an IPC channel (<code>spawnSelf</code>, or a spawn of your own from
          {" "}
          <code>childCommand</code>) itself. Under plain <code>deno run</code> the sidecar needs
          {" "}
          <code>permissions.run</code>{" "}
          to cover the executable (<code>["*"]</code>, since its installed path is only known on the
          user&apos;s machine), and <code>spawnSelf</code> throws the reason when it doesn&apos;t.
        </li>
        <li>
          The child&apos;s stdout is the module&apos;s alone: denext&apos;s pinned runtime prints
          its launch messages on stderr, so a line protocol (MCP, ACP) starts clean, from{" "}
          <code>spawnSelf</code> or a spawn of your own from <code>childCommand</code>.
        </li>
        <li>
          It works in <code>denext desktop run</code> / <code>dev</code>{" "}
          and in a packaged app on macOS, Windows and Linux; under <code>deno run desktop.ts</code>
          {" "}
          the child is <code>deno run</code>{" "}
          with the app&apos;s own Deno flags (<code>process.execArgv</code>: scoped grants,{" "}
          <code>--unstable-*</code>,{" "}
          <code>--config</code>, …) on denext&apos;s Deno, or on an older one the permissions the
          app holds unscoped and the unstable features it can be seen to run with (<code>
            --unstable-kv
          </code>, <code>-cron</code>, <code>-net</code>, <code>-broadcast-channel</code>,{" "}
          <code>-webgpu</code>); either way followed by the <code>desktop.denoFlags</code> that{" "}
          <code>deno run</code> takes (all but{" "}
          <code>--exclude-unused-npm</code>) and the run did not give already. An unmodified{" "}
          <code>spawn(process.execPath, …)</code>{" "}
          without an IPC channel starts a second copy of the app instead: use{" "}
          <code>spawnSelf</code>.
        </li>
      </ul>
      <h3 id="desktop-sidecars-detached">Detached sidecars: a process that outlives the app</h3>
      <p>
        Every sidecar above ends with the app. A terminal wants its shells to survive quitting: a
        daemon that keeps running, which the next launch finds and reattaches to.{" "}
        <code>detached: true</code> on a module sidecar is that contract:
      </p>
      <Code lang="ts">
        {`sidecars: [{
  name: "ptyd",
  run: { module: "./desktop/ptyd.ts" },
  detached: true,                       // or { exitAfterMs: 600_000, keepAcrossUpdates: false }
  port: "auto",
  ready: { signal: true },
  secrets: { token: "$random" },
  logs: "file",
}],

// desktop/ptyd.ts: the daemon
const sc = globalThis.denextSidecar;
const server = startPtyServer(sc.port, sc.secrets.token);
sc.detached.onAttachedChange((attached) => {
  // false: the last app window quit; the shells keep running.
  server.setBackgroundMode(!attached);
});
sc.onShutdown(() => server.closeAll()); // stop(), stopSidecars(), an update
sc.ready();`}
      </Code>
      <ul>
        <li>
          A detached sidecar runs as its own OS process, not in a worker: the app&apos;s own
          executable started again, headless, on the sidecar&apos;s module (the{" "}
          <a href="#desktop-sidecars-children">child shape</a>{" "}
          above, started by the app itself), in a session / process group of its own (on Windows,
          its own console-less process group), its stdin closed and its output appended to its log
          file (<code>logs: "file"</code> / <code>"both"</code>{" "}
          — the file stays open in the sidecar, so it keeps logging after the app quit) or dropped (
          <code>"inherit"</code> /{" "}
          <code>"none"</code>: an inherited terminal would tie it to the app). It gets{" "}
          <code>name</code>, <code>port</code>, <code>bootstrap</code>, <code>secrets</code>,{" "}
          <code>ready()</code>, <code>onShutdown(fn)</code> and{" "}
          <code>detached: {"{"} attached, onAttachedChange(fn) {"}"}</code>{" "}
          (whether at least one app instance holds its control connection) on{" "}
          <code>denextSidecar</code>, with <code>child: true</code>. <code>args</code>,{" "}
          <code>env</code>, <code>loginShellEnv</code>, <code>port</code>, <code>ready</code> (but
          {" "}
          <code>ready.stdout</code>: its output never reaches the app), <code>restart</code>,{" "}
          <code>expose</code>, <code>proxy</code> and <code>permissions</code> keep their meaning.
        </li>
        <li>
          Its log file (<code>{"<app data>/logs/sidecar-<name>.log"}</code>) keeps the same 5 MB
          bound as an ordinary sidecar&apos;s, for as long as the process runs (days, across
          reattaches): a log over 5 MB when the app starts it is renamed to <code>.1</code>{" "}
          first, and the sidecar itself checks its log every 10 seconds, one check at a time. A log
          past 5 MB is copied to <code>.1</code>{" "}
          (replacing the previous one) and then truncated in place, not renamed, because the process
          keeps writing through the descriptor the app opened for it in append mode; its next write
          lands at the start of the emptied file. Output written while the copy itself runs may be
          lost.
        </li>
        <li>
          Quitting the app does not stop it: the app only closes its control connection. The next
          launch finds it in the app&apos;s registry and reattaches:{" "}
          <code>sidecar(name).status</code> has <code>detached: true</code> and{" "}
          <code>reattached: true</code>, the same{" "}
          <code>pid</code>, and the port, values and secrets it was started with (the record keeps
          them, so the relaunched app and its page can still talk to it); <code>ready</code>{" "}
          is not checked again. While the app runs, the control connection closing means the sidecar
          ended, and <code>restart</code> applies (a restart is a fresh start).
        </li>
        <li>
          <code>sidecar(name).stop()</code> really ends it (its <code>onShutdown</code>{" "}
          handlers, then exit; within{" "}
          <code>shutdown.graceMs</code>, at most 30 s) and removes its record;{" "}
          <code>restart()</code> is stop then a fresh start. <code>stopSidecars()</code>{" "}
          and installing a full-app update stop detached sidecars too: there is one behaviour,
          everything stops (the binary is about to be replaced, and on Windows a running copy locks
          it).
        </li>
        <li>
          Two instances of the app starting at once (without{" "}
          <code>singleInstance</code>) take a start lock in the registry, so one name never gets two
          processes: the second reattaches.
        </li>
        <li>
          On <code>runDesktop</code>&apos;s result, <code>detachedSidecars()</code>{" "}
          lists the registry (<code>
            {"{"} name, pid, startedAt, appVersion, reachable, declared {"}"}
          </code>) and <code>stopDetachedSidecar(name)</code>{" "}
          stops one, a leftover the app no longer declares included. The page sees the two status
          flags through <code>sidecarStatus</code> / <code>onSidecarStatus</code>.
        </li>
        <li>
          <code>denextSidecar.spawnSelf(args, {"{"} detached: true {"}"})</code>{" "}
          in an ordinary sidecar is Node&apos;s{" "}
          <code>detached</code>: a process nothing supervises, records or can find again.{" "}
          <code>detached: true</code> on the definition is the supported contract.{" "}
          <code>denext desktop add sidecar --entry … --detached</code> writes one.
        </li>
      </ul>
      <h4 id="desktop-sidecars-detached-registry">The registry and the control connection</h4>
      <p>
        Each detached sidecar has a record, <code>&lt;app data&gt;/sidecars/&lt;name&gt;.json</code>
        {" "}
        (the folder <code>0700</code>, the record <code>0600</code>, written atomically):{" "}
        <code>
          {"{"} v, name, pid, startedAt, appVersion, control: {"{"} host, port{" "}
          {"}"}, key, port, values, secrets {"}"}
        </code>. <code>key</code>{" "}
        is 32 random bytes the app makes for each start and hands the sidecar over its IPC channel
        (never in argv or the environment); <code>appVersion</code>{" "}
        is the version the full-app updater reports plus the executable&apos;s size and change time,
        so a build installed over the old one counts as another version too (
        <code>"dev"</code>{" "}
        outside a packaged app). Before the module runs, denext&apos;s code in the sidecar opens a
        loopback TCP control endpoint (<code>127.0.0.1</code>, a free port), which needs no
        permission beyond the loopback grant every packaged app has. Both sides prove the key on
        every connection without sending it: newline-delimited JSON, the client&apos;s and the
        server&apos;s nonces, an HMAC-SHA256 from each side over a label, its role and both nonces,
        checked in constant time. Any failure closes the socket with no detail; a line is at most 8
        KiB, a handshake must finish within 5 s, and at most 16 connections may be waiting to
        authenticate (one more closes the oldest of them, and an app whose connection was closed
        before the answer asks again three times before it calls the record stale). A reattached
        sidecar&apos;s port is the one it reports over the authenticated connection. An open
        authenticated connection is an attachment.
      </p>
      <h4 id="desktop-sidecars-detached-orphans">What ends a detached sidecar</h4>
      <ul>
        <li>
          <strong>An update:</strong>{" "}
          a launch whose app version differs from the record&apos;s asks the old process to shut
          down and starts a fresh one, unless <code>detached.keepAcrossUpdates: true</code>{" "}
          — which releases the running daemon instead of stopping it during full-app updates and
          reattaches across app versions. Set <code>detached.instance</code> (e.g.{" "}
          <code>"v3"</code>) to key the registry record as{" "}
          <code>&lt;name&gt;--&lt;instance&gt;</code> so multiple versioned daemons (such as{" "}
          <code>ptyd--v2</code> and{" "}
          <code>ptyd--v3</code>) coexist side-by-side without the cleanup pass killing live older
          versions.
        </li>
        <li>
          <strong>A dropped declaration:</strong>{" "}
          at launch, a record whose name the app no longer declares as detached is told to shut down
          and removed (an app that declares no sidecar at all still cleans its registry).
        </li>
        <li>
          <strong>A lost registry:</strong>{" "}
          the sidecar re-reads its own record every 30 s and whenever an app detaches; once it is
          gone, unreadable or holds another key (the app was uninstalled, its data reset, or another
          start replaced it), the sidecar shuts itself down. This is what cleans up after an
          uninstall.
        </li>
        <li>
          <strong>Idle (opt-in):</strong> <code>detached.exitAfterMs</code>{" "}
          (at least 1 000) ends it once no app has been attached that long; the timer starts when
          the last attachment closes and a new one cancels it. By default it stays until stopped.
        </li>
        <li>
          <strong>Stale records:</strong>{" "}
          a record whose endpoint does not authenticate (after a reboot or a crash) is deleted at
          the next start, its pid never touched. A sidecar no app attaches to within 30 s of its
          start ends itself.
        </li>
        <li>
          The OS ends it at logout and shutdown. It is not a login item and is never restarted on
          its own. On Windows, <code>detached: true</code> spawns with{" "}
          <code>CREATE_BREAKAWAY_FROM_JOB</code>{" "}
          so the child breaks out of a launcher&apos;s kill-on-close job object wherever that job
          permits{" "}
          <code>JOB_OBJECT_LIMIT_BREAKAWAY_OK</code>; it still ends early under a job object that
          forbids breakaway, <code>KillUserProcesses=yes</code>{" "}
          in systemd-logind, or a sandbox that ends the app&apos;s whole process tree (Flatpak,
          Snap).
        </li>
      </ul>
      <h4 id="desktop-sidecars-detached-security">Security</h4>
      <ul>
        <li>
          A detached sidecar keeps running with the app&apos;s baked permissions, its code signature
          and (macOS) its privacy grants after the last window closed and the app quit, with no Dock
          icon, tray or window. Tell the user: an app that uses it should show that something keeps
          running and offer to stop it (<code>detachedSidecars()</code> and{" "}
          <code>stopDetachedSidecar()</code> exist for that).
        </li>
        <li>
          The record holds the control key and the sidecar&apos;s secrets. Any process running as
          the same user can read it, and so command the sidecar or read its secrets: the boundary of
          the user&apos;s other app data, not a defense against same-user malware. Other users
          cannot (a <code>0600</code> file in a <code>0700</code>{" "}
          folder). On Windows the modes have no effect: the user profile&apos;s ACL is the
          protection.
        </li>
        <li>
          Any local process (any user) can connect to the control endpoint; none can authenticate
          without the key. Both sides prove it, so a process that took the port after the sidecar
          died cannot pass as it, and the key never crosses the socket. The connection is not
          encrypted (loopback), so no secret is ever sent over it: a relaunched app reads them from
          the record.
        </li>
        <li>
          denext never signals a process id it has not authenticated: a forced kill (only where the
          app holds the <code>run</code> permission) follows only an unanswered{" "}
          <code>shutdown</code>{" "}
          past its grace, and only for the pid the sidecar&apos;s own authenticated reply named on
          that connection, so pid reuse cannot make it kill an unrelated process. Without the
          permission <code>stop()</code> rejects with the reason and the status reads{" "}
          <code>failed</code>; the record is removed anyway, so the sidecar ends itself at its next
          registry check.
        </li>
        <li>
          The sidecar starts no window and no web engine. denext&apos;s pinned runtime admits it
          only as a fork of the running app (the self-fork rule above); under plain{" "}
          <code>deno run</code> the sidecar needs <code>permissions.run</code>{" "}
          over the executable, as <code>spawnSelf</code>{" "}
          does, with the same error. A detached sidecar bakes a write of{" "}
          <code>$APPDATA/sidecars</code> (its registry) into the packaged app.
        </li>
        <li>
          Only a module sidecar can detach: a program (<code>run.exec</code>) has no control channel
          denext can authenticate, so it could not be found and stopped again safely.
        </li>
      </ul>
      <p>
        A detached sidecar&apos;s own service (the PTY server above, say) can listen with{" "}
        <a href="#desktop-local-ipc">
          <code>listenLocalIpc</code>
        </a>{" "}
        instead of a loopback port: a Unix-domain socket or a named pipe that only the app&apos;s
        user can reach on macOS and Linux, found again by name with{" "}
        <code>localIpcPath</code>: the app hands its identifier to the sidecar when it starts it, so
        <code>localIpcPath(name)</code> needs no <code>appId</code> there either.
      </p>
      <h3 id="desktop-sidecars-login-shell">The user&apos;s login-shell environment</h3>
      <p>
        An app opened from the Dock, Finder or Launchpad on macOS (and from some Linux desktop
        launchers) inherits a minimal environment: <code>PATH</code> is{" "}
        <code>/usr/bin:/bin:/usr/sbin:/sbin</code>, so a backend cannot find what the user installed
        with Homebrew, nvm, asdf or mise (<code>git</code>, <code>node</code>, <code>codex</code>,
        {" "}
        <code>claude</code>). A sidecar that sets <code>loginShellEnv</code>{" "}
        starts with the environment a terminal would have, as an Electron app hydrates its own:
      </p>
      <Code lang="ts">
        {`sidecars: [{
  name: "agent",
  run: { exec: "codex" },              // a bare name, looked up on the login PATH
  loginShellEnv: true,                 // or { timeoutMs: 5_000, keys: ["SSH_AUTH_SOCK", "LANG"] }
}],`}
      </Code>
      <ul>
        <li>
          Once per launch of the app, when the first sidecar that asks starts (after the window is
          up, never in its way), the user&apos;s <code>$SHELL</code>{" "}
          runs as a login and interactive shell (<code>-l -i -c</code>: the same profile and rc
          files a terminal reads; zsh, bash, fish, ksh, sh and nu) and prints the variables between
          sentinels, so whatever the rc files print is ignored. A shell that fails is followed by
          the OS&apos;s default one (<code>/bin/zsh</code> then <code>/bin/bash</code> on macOS,
          {" "}
          <code>/bin/bash</code> then <code>/bin/sh</code> on Linux); csh and tcsh are skipped.
        </li>
        <li>
          The read has a budget across every shell tried (<code>timeoutMs</code>, default 3 000 ms;
          a shell past it is killed). On a failure or a timeout the app logs one warning (
          <code>desktop: sidecars: could not read the login-shell environment (…)</code>) and the
          sidecar starts with the inherited environment.
        </li>
        <li>
          <code>PATH</code>{" "}
          becomes the login shell&apos;s entries followed by the inherited ones it lacks; each of
          {" "}
          <code>keys</code>{" "}
          takes the login shell&apos;s value. They are laid under the sidecar&apos;s own{" "}
          <code>env</code> (which still wins): a module sidecar sees them in{" "}
          <code>process.env</code> (and so{" "}
          <code>node:child_process</code>), a program in its environment, and a bare{" "}
          <code>run.exec</code> name is looked up on that <code>PATH</code>.
        </li>
        <li>
          Only the sidecars that set it get them: never the page, never the app&apos;s own
          environment, and never a <code>DENO_*</code> / <code>DENEXT_*</code>{" "}
          variable (the probe shell starts without them too, and <code>keys</code>{" "}
          may not name one). On Windows, where a GUI app already gets the user&apos;s environment,
          it does nothing.
        </li>
        <li>
          The packaged app may run the usual shells (<code>/bin/zsh</code>,{" "}
          <code>/bin/bash</code>, Homebrew&apos;s and Linuxbrew&apos;s{" "}
          <code>fish</code>, …), baked into its <code>--allow-run</code>; a <code>$SHELL</code>{" "}
          elsewhere is refused and the default shell answers instead, unless the sidecar lists it in
          {" "}
          <code>permissions.run</code>.
        </li>
      </ul>
      <p>
        The app controls them from <code>desktop.ts</code> (<code>app.sidecar("server")</code>:{" "}
        <code>status</code>, <code>onStatus</code>, <code>restart</code>, <code>stop</code>,{" "}
        <code>whenReady</code>; <code>await installAppUpdateAndRelaunch()</code>{" "}
        stops every sidecar, detached ones included, and waits for them before it quits, and refuses
        with <code>sidecars_running</code> when one cannot be stopped), and the page from{" "}
        <code>denext/desktop/client</code>, token-gated like every bridge call:
      </p>
      <Code lang="ts">
        {`import { onSidecarStatus, restartSidecar, sidecarInfo } from "denext/desktop/client";

const { url, values } = await sidecarInfo("server"); // http://127.0.0.1:<port>, { token }
const stop = onSidecarStatus("server", (s) => setBanner(s.state === "ready" ? null : s.state));
await restartSidecar("server"); // after it gave up (state "failed")`}
      </Code>
      <p>
        To start a sidecar again after it gives up, put it under a supervisor:{" "}
        <code>sidecarService(app.sidecar("server"))</code> from <code>denext/server</code>{" "}
        is a child of{" "}
        <a href="/docs/services#supervising-what-denext-already-runs">
          <code>supervise()</code>
        </a>{" "}
        in <code>desktop.ts</code>. The sidecar keeps its own restarts with backoff; once it is{" "}
        <code>failed</code>, the supervisor counts a crash and starts it again with a fresh attempt
        count.
      </p>
      <p>
        A module sidecar runs with the app&apos;s permissions (one process):{" "}
        <code>permissions</code> is baked into the package like{" "}
        <code>desktop.extraPermissions</code>, and a program of the project bakes an unscoped{" "}
        <code>--allow-run</code>{" "}
        (it runs from the cache folder, whose path is only known on the user&apos;s machine), unless
        the runtime can scope it as above.
      </p>

      <h3 id="desktop-local-ipc">Local IPC: a channel with no loopback port</h3>
      <p>
        A desktop app and its helper processes (a detached sidecar, a CLI of the app) can talk over
        a Unix-domain socket on macOS and Linux and a named pipe on Windows, with no TCP port
        another program could reach. <code>Deno.listen</code>{" "}
        has no named-pipe transport, but the runtime&apos;s <code>node:net</code> does, so{" "}
        <code>denext/desktop</code> exports one API over it for every OS:
      </p>
      <Code lang="ts">
        {`import { connectLocalIpc, listenLocalIpc, localIpcPath } from "denext/desktop";

const path = localIpcPath("ptyd"); // where the channel "ptyd" lives for this app and user

// The server (the app, or a detached sidecar's own service):
await using server = await listenLocalIpc(path, (conn) => {
  conn.readable.pipeTo(conn.writable); // each connection is a pair of web streams
});

// A client (the app, a CLI, another helper):
await using conn = await connectLocalIpc(path, { timeoutMs: 2_000 });
const writer = conn.writable.getWriter();
await writer.write(new TextEncoder().encode("hello"));
await writer.close(); // a half close: the reply keeps flowing
for await (const chunk of conn.readable) console.log(chunk);`}
      </Code>
      <ul>
        <li>
          <code>localIpcPath(name, {"{"} dir?, appId?, user?, os? {"}"})</code>{" "}
          — the channel&apos;s path. <code>name</code> is 1 to 64 of <code>[A-Za-z0-9._-]</code>
          {" "}
          starting with a letter or digit (anything else is refused: it becomes part of a path).
          macOS / Linux: <code>&lt;dir&gt;/&lt;name&gt;.sock</code>, <code>dir</code>{" "}
          defaulting to the app&apos;s data folder + <code>/ipc</code> (created <code>0700</code>
          {" "}
          on the first listen). A socket path longer than <code>sun_path</code>{" "}
          allows (103 bytes on macOS, 107 on Linux) is refused: pass a shorter{" "}
          <code>dir</code>. Windows:{" "}
          <code>\\.\pipe\&lt;appId&gt;.&lt;user&gt;.&lt;name&gt;</code>, where <code>user</code>
          {" "}
          is a short SHA-256 prefix of the user&apos;s profile folder (not secret, not the user
          name), so two users of one machine never share a pipe name. <code>appId</code> defaults to
          {" "}
          <code>desktop.app.identifier</code>, as <code>resolveDesktopCapabilities</code>{" "}
          registered it (a detached sidecar gets it from the app that starts it); a process where
          neither happened (a module sidecar&apos;s worker, a CLI) passes <code>appId</code>{" "}
          (or, on Unix, <code>dir</code>).
        </li>
        <li>
          <code>listenLocalIpc(path, onConnection, {"{"} signal? {"}"})</code>{" "}
          resolves to a server with <code>path</code>, <code>close()</code> and{" "}
          <code>Symbol.asyncDispose</code>; <code>close()</code>{" "}
          stops listening, ends the open connections and removes the socket file. On Unix an
          existing socket that answers is never taken over (<code>AddrInUse</code>), one that does
          not (left by a crash) is replaced, a file that is not a socket is refused, and the bound
          socket is made <code>0600</code>.
        </li>
        <li>
          <code>connectLocalIpc(path, {"{"} timeoutMs?, signal? {"}"})</code> rejects with{" "}
          <code>NotFound</code> / <code>ConnectionRefused</code> when nothing listens,{" "}
          <code>TimedOut</code> after <code>timeoutMs</code>{" "}
          (default 5000) and the signal&apos;s reason on an abort. A connection has{" "}
          <code>readable</code>, <code>writable</code> (closing it half-closes),{" "}
          <code>close()</code> (both directions at once) and <code>Symbol.asyncDispose</code>.
        </li>
        <li>
          <strong>On Windows both ends must be denext&apos;s.</strong>{" "}
          A named pipe has no half-close, so on a pipe each write travels as frames: a 4-byte
          little-endian length, then the bytes (at most 1 MiB a frame; a longer write is split), and
          a zero-length frame means &quot;this side writes no more&quot;. A pipe channel therefore
          talks only to another <code>listenLocalIpc</code> /{" "}
          <code>connectLocalIpc</code>, or to a program that speaks the same framing. On macOS and
          Linux the socket carries the bytes as written, so a client in any language can connect.
        </li>
      </ul>
      <h4 id="desktop-local-ipc-permissions">Permissions</h4>
      <p>
        The runtime checks a socket or pipe path for read and write access to the path and for the
        network grant <code>unix:&lt;path&gt;</code> (<code>--allow-net=unix:&lt;path&gt;</code>, or
        {" "}
        <code>--allow-net-listen</code> / <code>--allow-net-connect</code>{" "}
        with the split flags), on Windows as on Unix. A refused check rejects with{" "}
        <code>NotCapable</code> naming the grants for that path. A <code>unix:</code>{" "}
        grant names one exact path: an absolute one, or one in the app&apos;s own folders written
        with the folder token right after <code>unix:</code> (<code>
          unix:$DENO_DESKTOP_DATA/ipc/ctl.sock
        </code>,{" "}
        <code>unix:$DENO_DESKTOP_CACHE/…</code>), which a runtime that expands the token in a
        network grant turns into the per-user path at launch, as it does a read or write grant.{" "}
        <code>desktop.extraPermissions.net</code> / <code>netListen</code> / <code>netConnect</code>
        {" "}
        and a sidecar&apos;s <code>permissions</code>{" "}
        accept those two forms only; anything else (<code>$APPDATA</code>, a relative path, a{" "}
        <code>..</code>{" "}
        segment) is a config error, since the runtime would refuse to start. A token entry needs
        {" "}
        <code>desktop.app.identifier</code>{" "}
        and denext&apos;s pinned runtime; a build on a runtime that does not expand it (the stock
        runtime, a local runtime build) fails instead of baking a grant the app would refuse. On
        macOS and Linux an app that serves a channel at <code>localIpcPath(name)</code>{" "}
        (its data folder&apos;s{" "}
        <code>ipc/&lt;name&gt;.sock</code>) grants that socket and the folder:
      </p>
      <Code lang="ts">
        {`desktop: {
  app: { identifier: "com.acme.app" },
  extraPermissions: {
    write: ["$APPDATA/ipc"],   // and read, under desktop.permissions: "strict"
    netListen: ["unix:$DENO_DESKTOP_DATA/ipc/ctl.sock"], // the server
    netConnect: ["unix:$DENO_DESKTOP_DATA/ipc/ctl.sock"], // a client in the app
  },
},`}
      </Code>
      <p>
        For packaged apps on both POSIX and Windows, enable{" "}
        <code>desktop.capabilities.localIpc: true</code>{" "}
        (<code>denext desktop add local-ipc</code>) with <code>desktop.app.identifier</code>{" "}
        set: it bakes <code>unix:$DENO_DESKTOP_IPC</code>, which the runtime expands to{" "}
        <code>&lt;app data&gt;/ipc</code> (with matching read/write grants) on macOS/Linux and to
        {" "}
        <code>\\.\pipe\&lt;appId&gt;.&lt;user&gt;.</code> on Windows — no global{" "}
        <code>--allow-write</code> or <code>net: ["*"]</code> needed. You can also list{" "}
        <code>"unix:$DENO_DESKTOP_IPC"</code> directly in{" "}
        <code>desktop.extraPermissions.netListen</code> / <code>netConnect</code>.
      </p>
      <p>
        A Windows pipe (<code>\\.\pipe\&lt;appId&gt;.&lt;user&gt;.&lt;name&gt;</code>) is not in a
        folder and its name holds a per-user token, so a Windows build, or a socket outside the
        app&apos;s folders, grants the direction instead:
      </p>
      <Code lang="ts">
        {`desktop: {
  extraPermissions: {
    write: ["$APPDATA/ipc"],   // and read, under desktop.permissions: "strict"
    netListen: ["*"],          // the server; netConnect: ["*"] for a client in the app
  },
},`}
      </Code>
      <p>
        <code>netListen: ["*"]</code> is an unscoped <code>--allow-net-listen</code>{" "}
        (any port too); where the runtime has no split flags it is folded into one unscoped{" "}
        <code>--allow-net</code>.
      </p>
      <h4 id="desktop-local-ipc-security">Security</h4>
      <ul>
        <li>
          macOS / Linux: the socket is <code>0600</code>{" "}
          in a folder that must be owned by the user (or root) and not writable by its group or
          others unless sticky; otherwise <code>listenLocalIpc</code>{" "}
          refuses (<code>PermissionDenied</code>), as another user could replace the socket. Other
          users cannot connect; any process of the same user can.
        </li>
        <li>
          Windows: the runtime creates every instance of the pipe with an owner-only DACL (granting
          access to the creating user and LocalSystem only — no other local account can open it or
          add an instance), unlimited concurrent pending instances (fixing the legacy 4-instance
          ceiling), the first instance with <code>FILE_FLAG_FIRST_PIPE_INSTANCE</code>{" "}
          so a server never joins a pipe another process created (it fails with{" "}
          <code>AddrInUse</code>), and <code>PIPE_REJECT_REMOTE_CLIENTS</code>{" "}
          so a client on another machine is refused. The pipe namespace is still machine-wide: a
          process (of any user) that creates the name first makes the app&apos;s{" "}
          <code>listenLocalIpc</code>{" "}
          fail, and the app&apos;s clients then reach that process instead. Where the runtime
          reports who serves a pipe connection (<code>Deno.pipeServerIdentity</code>),{" "}
          <code>connectLocalIpc</code> refuses it with <code>PermissionDenied</code>{" "}
          unless this user serves it: a server run by another user, a pipe another user owns, or one
          whose identity cannot be read is closed before anything is sent. On a runtime that does
          not report it the check is skipped, and the client is connected to whichever process holds
          the name.
        </li>
        <li>
          So a channel that carries anything sensitive authenticates before it sends: the client
          proves a secret the server checks (an app can keep one in its own data folder, which other
          users cannot read), and the server writes nothing to a connection until it has.
        </li>
      </ul>

      <h2 id="desktop-runtime">The denext Deno Desktop runtime</h2>
      <p>
        <code>denext desktop run</code>, <code>dev</code>, <code>package</code> and the scaffolded
        {" "}
        <code>scripts/package-*.ts</code>{" "}
        build on denext&apos;s pinned Deno Desktop runtime: a prebuilt <code>libdenort</code>{" "}
        and laufey backend hosts from{" "}
        <a href="https://github.com/Brainwires/deno/releases">Brainwires/deno</a>{" "}
        (Deno 2.9.8 plus the patches behind the stable app origin, per-app web storage, deep links
        and single instance). The build runs on{" "}
        <a href="/docs/toolchain">
          denext&apos;s Deno toolchain
        </a>{" "}
        (the same release&apos;s CLI); denext points it at the runtime through{" "}
        <code>DENORT_DESKTOP_BIN</code> and <code>LAUFEY_DEV_DIR</code>.
      </p>
      <p>
        Every change the runtime makes to stock Deno Desktop and why, how it is tested and verified,
        and how it retires upstream:{" "}
        <a href="/docs/desktop-runtime">Our Deno Desktop runtime: what we ship and why</a>.
      </p>
      <ul>
        <li>
          <strong>denext&apos;s Deno, built from 2.9.8.</strong>{" "}
          The runtime is built from Deno 2.9.8, and <code>deno desktop</code>{" "}
          embeds it, so the build runs on denext&apos;s Deno toolchain built from that release.{" "}
          <code>denext desktop run</code>, <code>dev</code> and <code>package</code> (and{" "}
          <code>denext task desktop:package</code>) build on it; an upstream <code>deno</code>{" "}
          (a plain <code>deno task</code>) fails before the build with the fix. denext 5.0 refuses
          {" "}
          <code>DENEXT_DESKTOP_RUNTIME=stock</code>; a download error ends with the one way out,
          {" "}
          <code>DENEXT_DESKTOP_RUNTIME_DIR</code> (a runtime build of your own).
        </li>
        <li>
          <strong>Downloaded once, verified before use.</strong>{" "}
          The archive for your target and its backend (<a href="#desktop-backend">
            <code>desktop.backend</code>
          </a>{" "}
          for that OS, <code>webview</code> by default, or{" "}
          <code>cef</code>) is pinned in denext by URL, size and SHA-256. It streams to a temp file,
          is refused the moment it outgrows its pinned size, and is extracted only after its size
          and SHA-256 match. Extraction refuses absolute paths, <code>..</code>{" "}
          entries, links that leave the directory and special files. The result moves into{" "}
          <code>denext-desktop-runtime/&lt;version&gt;/&lt;target&gt;-&lt;backend&gt;/</code>{" "}
          in Deno&apos;s cache (<code>DENO_DIR</code>, else its default) in one rename, with a
          marker holding every file&apos;s size and SHA-256. Two builds at once are safe.
        </li>
        <li>
          <strong>Offline after the first download.</strong>{" "}
          A cached runtime is reused without the network (a size check against the marker;{" "}
          <code>--verify-runtime</code>{" "}
          re-hashes every file, as does the first use a week after the last full check). With no
          cache and no network the build stops and says so.
        </li>
        <li>
          <strong>Provenance.</strong> A fresh download is also checked with{" "}
          <code>gh attestation verify</code>{" "}
          whenever the GitHub CLI is signed in, and the build says so when it is not (the SHA-256
          pin is enforced either way). <code>--attest-runtime</code> makes the check required;{" "}
          <code>DENEXT_DESKTOP_RUNTIME_ATTEST=0</code> turns it off.
        </li>
        <li>
          <strong>Targets.</strong>{" "}
          macOS (arm64, x86_64), Linux (x86_64, arm64) and Windows (x86_64), each with the{" "}
          <code>webview</code> and <code>cef</code>{" "}
          backends. Linux and Windows apps package from any host: Deno 2.9.8&apos;s CLI looks a
          prebuilt backend up under the host&apos;s executable name, so for a Windows app on macOS
          or Linux (or a Linux app on Windows) denext hard-links the backend&apos;s directory beside
          the verified runtime with the binary under that name (<code>
            &lt;target&gt;-&lt;backend&gt;.cross-host
          </code>
          in the cache). macOS apps package on a Mac (codesign).
        </li>
        <li>
          <strong>No traffic of its own.</strong> The <code>cef</code>{" "}
          backend makes no network requests of its own (denext&apos;s runtime), so the only requests
          a CEF window makes are the app&apos;s
          (<a href="/docs/desktop-runtime#no-network-requests-from-the-cef-backend">
            what it turns off
          </a>), with no DNS-over-HTTPS (secure DNS) connections, even when the system resolver is a
          DoH provider. So a Linux CEF window never downloads Hunspell dictionaries: denext&apos;s
          runtime ships them for en-US, en-GB, de-DE, fr-FR, es-ES, pt-BR and it-IT, and an app adds
          other languages by putting their <code>.bdic</code> files in <code>dictionaries/</code>
          {" "}
          beside the host executable in its bundle (Windows and macOS use the OS spellchecker).
        </li>
        <li>
          <code>denext doctor</code>{" "}
          reports the pinned runtime version, whether it is cached and verified for this machine,
          and whether <code>deno</code> is denext&apos;s runtime built from the release it needs.
        </li>
      </ul>
      <Code lang="sh">
        {`DENEXT_DESKTOP_RUNTIME_DIR=~/src/deno-runtime denext desktop run   # a local runtime build,
                                                      # unverified (runtime development)`}
      </Code>
      <p>
        The packaging script downloads the runtime (the <code>desktopRuntimeEnv</code> call from
        {" "}
        <code>denext/desktop</code>), not the app, so the packaged app&apos;s baked{" "}
        <code>--allow-*</code> do not change.
      </p>

      <h2 id="desktop-app-origin">A stable app origin</h2>
      <p>
        The stock Deno Desktop runtime serves the window from{" "}
        <code>http://127.0.0.1:&lt;port&gt;</code>{" "}
        with a new port every launch, so the page's origin changes each time. denext&apos;s pinned
        runtime serves it from one origin instead: <code>app://localhost</code>{" "}
        by default, or your own with <code>desktop.app.origin</code> (with{" "}
        <code>desktop.app.identifier</code>), the same on every launch and machine:
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default {
  desktop: {
    app: {
      identifier: "com.example.myapp", // required with an origin
      origin: "myapp://app",
    },
  },
};`}
      </Code>
      <ul>
        <li>
          The origin is <code>&lt;scheme&gt;://&lt;host&gt;</code> with a custom scheme.{" "}
          <code>http</code>, <code>https</code>, <code>file</code>, <code>ws</code>,{" "}
          <code>wss</code>, <code>ftp</code>, <code>blob</code>, <code>data</code>,{" "}
          <code>about</code>{" "}
          and the browser-internal schemes are refused, as are a port, a path and userinfo. Scheme
          and host are lower-cased.
        </li>
        <li>
          An origin needs <code>desktop.app.identifier</code>{" "}
          (a reverse-DNS id): web storage is keyed by origin, so two apps sharing an origin would
          otherwise share it. Config validation, <code>denext doctor</code>{" "}
          and the desktop entry all refuse an origin without one.
        </li>
        <li>
          The packaging scripts write <code>.deno-desktop/app.json</code>{" "}
          (the origin and identifier), add it to <code>compile.include</code> in{" "}
          <code>deno.json</code> (keeping your other entries), and put a{" "}
          <code>laufey-launch.json</code> in the packaged app (<code>Contents/Resources</code>{" "}
          on macOS, next to the executable on Windows and Linux) with the app id, the origin's
          scheme and <code>"bridgeOrigins"</code>: the native JS bridge (<code>bind()</code>{" "}
          handlers) serves the app origin only. To let another document call a binding, such as an
          identity provider page the window navigates to, list its origin in{" "}
          <code>desktop.app.bridgeOrigins</code> and in that binding&apos;s{" "}
          <code>bind(name, fn, {"{ origins }"})</code>. Two wildcard forms exist:{" "}
          <code>"&lt;scheme&gt;://*"</code> (every origin of that scheme, such as{" "}
          <code>"https://*"</code>) and <code>"*"</code>{" "}
          (every document the window loads). Each widens the bridge past the app, so config
          validation warns about them; list exact origins unless you need one.{" "}
          Under denext&apos;s runtime the file also sets{" "}
          <code>"strictPolicy": true</code>: whatever policy it leaves out fails closed, so a launch
          file without <code>bridgeOrigins</code>{" "}
          (and without a custom scheme) gives the bridge to no document, and one without{" "}
          <code>"passkeyRpIds"</code> (the <code>passkeys</code> capability&apos;s{" "}
          <code>rpIds</code>) refuses every passkey ceremony. denext&apos;s packaging always writes
          {" "}
          <code>bridgeOrigins</code>, and <code>passkeyRpIds</code> whenever <code>passkeys</code>
          {" "}
          is on; <code>denext doctor</code> and <code>denext desktop doctor</code>{" "}
          flag a project whose launch file would lack either (or whose package scripts don&apos;t
          write it: <code>denext desktop package --regenerate-scripts</code>).{" "}
          <code>denext desktop run</code> and <code>dev</code> write the same <code>app.json</code>.
        </li>
        <li>
          <strong>The window stays on the app origin</strong>{" "}
          (denext&apos;s runtime), whichever origin it is (<code>app://localhost</code>{" "}
          included). A top-level navigation to any other origin (a link,{" "}
          <code>location = …</code>, a form, a server redirect, <code>window.open()</code>,{" "}
          <code>target="_blank"</code>) never loads in the window: an <code>http(s)</code>{" "}
          destination opens in the user&apos;s browser instead (a popup only from a user action: one
          a script opens on a timer or on load opens nothing; and at most 3 browser opens a second
          per window, so a page navigating away in a loop or a redirect loop can&apos;t flood the
          browser with tabs: the rest are cancelled and logged), and anything else (<code>
            file:
          </code>, a custom scheme) is dropped. Iframes are not affected; the CSP&apos;s{" "}
          <code>frameSrc</code>{" "}
          decides what the page may frame. To let the window itself navigate to another origin, such
          as an identity provider that signs in inside the window, list it in{" "}
          <code>desktop.app.allowedNavigationOrigins</code> (exact origins, written to{" "}
          <code>app.json</code>). On Linux (WebKitGTK) the refused request has already been sent
          when the window stops it; nothing it returns is shown or run.
        </li>
        <li>
          To decide in code, pass <code>runDesktop({"{ onWillNavigate }"})</code>{" "}
          (or subscribe later with <code>onWillNavigate(fn)</code> on its result, or{" "}
          <code>host.onWillNavigate(fn)</code>{" "}
          in an extension). It sees the top-level navigations pages start (links, scripts, forms,
          server redirects) in every window before the static policy: <code>event.url</code>,{" "}
          <code>event.window</code>, <code>event.kind</code> (<code>"link"</code>,{" "}
          <code>"script"</code>, <code>"redirect"</code>, <code>"other"</code>;{" "}
          <code>"window-open"</code>{" "}
          is reserved, as popups keep their own rule and are not reported) and{" "}
          <code>event.initiator</code> when the engine says. <code>event.preventDefault()</code>
          {" "}
          refuses it (nothing loads, nothing opens in the browser); <code>event.allow()</code>{" "}
          loads it in the window although the policy would send it to the browser. A refusal wins;
          decide synchronously (a returned promise is not waited for), and a throw is logged and
          decides nothing. The hook needs a Deno Desktop runtime that dispatches the event (one that
          publishes <code>Deno.desktop.navigationEvents</code>;{" "}
          <code>
            runtimeHasNavigationEvents()
          </code>{" "}
          from <code>denext/desktop</code>{" "}
          tells); on any other the static policy decides alone and the hook is never called.
          <Code lang="ts">
            {`await runDesktop({
  importMetaUrl: import.meta.url,
  onWillNavigate: (event) => {
    const url = new URL(event.url);
    if (event.kind === "script" && url.protocol === "http:") event.preventDefault();
    if (url.origin === "https://login.example.com") event.allow();
  },
});`}
          </Code>
          It is not called for back / forward, reloads, sub-frames, popups (<code>
            window.open
          </code>, <code>target="_blank"</code>), <code>about:blank</code> /{" "}
          <code>about:srcdoc</code>{" "}
          or the runtime&apos;s own navigation. How the engine waits for the answer differs:
          <ul>
            <li>
              WKWebView (macOS) holds the navigation until the hook has decided.
            </li>
            <li>
              CEF and WebView2 can&apos;t hold one, so while a hook is subscribed each navigation is
              cancelled and started again once it may load, as a new history entry. WebView2 starts
              it again as a GET of its URL, so a form POST arrives without its body; CEF keeps a
              same-origin POST&apos;s method and body and loads a cross-origin one by URL.
            </li>
            <li>
              WebKitGTK (Linux, 2.40 and later; an older one never calls the hook) decides a page
              with no child frames at the navigation action, before anything loads. For a page with
              child frames, a redirect, a reload or back / forward it decides at the response: the
              request has already been sent. Either way every <code>kind</code> is{" "}
              <code>"other"</code> with no{" "}
              <code>initiator</code>, and back / forward and reloads are reported too.
            </li>
          </ul>
        </li>
        <li>
          In the window, the app's server code reads the origin from{" "}
          <code>DENO_DESKTOP_APP_ORIGIN</code>. WebSockets cannot use the custom scheme, so the page
          dials the loopback relay at <code>DENO_DESKTOP_WS_URL</code>{" "}
          (<code>ws://127.0.0.1:&lt;port&gt;/.deno-desktop-relay/&lt;token&gt;</code>). The relay
          admits only requests that carry its per-launch token and whose <code>Origin</code>{" "}
          is the app origin. It strips the prefix, so the server sees{" "}
          <code>GET /your/path</code>. Child processes do not inherit the variable.
        </li>
        <li>
          The desktop runtime hands the relay URL to the app&apos;s top-level page as{" "}
          <code>__denext.wsUrl</code>, only where the per-launch token goes, because it carries the
          relay's token. A frame whose request says so (<code>Sec-Fetch-Dest</code>) gets neither.
          Where the engine omits that header, the <code>Origin</code>{" "}
          check still holds, so only a same-origin frame (one showing the app&apos;s own pages)
          could receive it. denext&apos;s Live client (<code>&lt;Live&gt;</code>,{" "}
          <code>useLive</code>,{" "}
          <code>usePresence</code>, channels and subscriptions) dials it on its own. For your own
          sockets, use <code>desktopWebSocketUrl(path)</code> from{" "}
          <code>denext/desktop/client</code>. In such a window it returns the relay URL with{" "}
          <code>path</code> appended (a <code>/path</code> or a bare <code>?query</code>), and{" "}
          <code>ws(s)://&lt;host&gt;</code> everywhere else. <code>desktopWsUrl()</code>{" "}
          returns the relay URL itself.
          <Code lang="ts">
            {`import { desktopWebSocketUrl } from "denext/desktop/client";

const socket = new WebSocket(desktopWebSocketUrl("/api/events"));`}
          </Code>
          The socket carries the page&apos;s own <code>Origin</code> (the app origin, e.g.{" "}
          <code>myapp://app</code>), and the desktop runtime checks it again before your{" "}
          <code>onRequest</code> or a proxied backend sees the upgrade. A backend behind{" "}
          <code>spa.proxy</code> that checks the WebSocket <code>Origin</code>{" "}
          must accept the app origin.
        </li>
        <li>
          A denext backend accepts the app&apos;s own <code>desktop.app.origin</code>{" "}
          wherever it accepts same-origin: Server Actions, the typed-API batch, the Live socket,
          {" "}
          <code>denextAuth</code>&apos;s POSTs and the <code>denext dev</code>{" "}
          origin gate. The match is exact (the normalized{" "}
          <code>myapp://app</code>); another scheme or host is refused, and nothing changes while
          {" "}
          <code>desktop.app.origin</code>{" "}
          is unset. A separate backend project lists the desktop app&apos;s origin in{" "}
          <a href="/docs/config#dev-server">
            <code>allowedDevOrigins</code>
          </a>{" "}
          (dev) or <code>createApp</code>&apos;s{" "}
          <code>allowedOrigins</code>. Any local program can send any{" "}
          <code>Origin</code>, so these checks guard against browsers, and a web page cannot produce
          a custom-scheme origin: accepting the app&apos;s own origin does not widen browser-borne
          CSRF.
        </li>
      </ul>
      <Callout kind="note">
        The custom origin needs{" "}
        <a href="#desktop-runtime">
          denext&apos;s pinned Deno Desktop runtime
        </a>, which <code>denext desktop</code>{" "}
        and the package scripts use by default. A packaged app with an origin and an identifier
        keeps its <code>localStorage</code>{" "}
        across launches (checked on macOS, Linux and Windows with the webview backend). An app built
        outside denext on an upstream Deno Desktop runtime ignores the origin and serves the window
        on a loopback port (the desktop entry logs that the origin is not in effect); the security
        gates detect which runtime they are under.
      </Callout>
      <h3 id="desktop-app-origin-iframes">A local server in an iframe</h3>
      <p>
        The app origin is a secure context on every engine (the custom scheme is registered as
        secure, with CORS and fetch, on CEF, WebView2 and WebKitGTK; WKWebView treats a handled
        scheme as secure), so a frame from <code>http://</code>{" "}
        is held to the engine&apos;s mixed-content rule, and the window&apos;s navigation guard
        never looks at frames, only the top-level page. <code>http://localhost</code> and{" "}
        <code>http://127.0.0.1</code>{" "}
        are trustworthy origins, which Chromium (CEF, WebView2) loads in a frame;{" "}
        <code>http://*.localhost</code>{" "}
        is trustworthy on Chromium, and on WebKit (WKWebView, WebKitGTK) only on recent versions;
        any other plain-<code>http</code> host (
        <code>http://app.test</code>) is blocked as mixed content on every engine. WebKit has also
        upgraded <code>http://localhost</code> requests from a secure page to{" "}
        <code>https</code>, so test such a frame on WKWebView and WebKitGTK. List the frame&apos;s
        origins in <code>csp.frameSrc</code>, serve anything but localhost over{" "}
        <code>https</code>, or reach it through the app&apos;s own origin (
        <a href="/docs/spa">
          <code>spa.proxy</code>
        </a>).
      </p>

      <h2 id="desktop-preload">A preload script</h2>
      <p>
        <code>desktop.preload</code>{" "}
        is Electron's preload for Deno Desktop: a module that runs in the window before any of the
        page's scripts, to expose bridges such as <code>window.desktopBridge</code>{" "}
        or Clerk's before the app reads them.
      </p>
      <Code lang="ts">
        {`// denext.config.ts
export default { desktop: { preload: "./desktop/preload.ts" } };`}
      </Code>
      <ul>
        <li>
          A desktop export (<code>denext desktop run</code>, the package scripts, or{" "}
          <code>denext export --platform macos|windows|linux</code>) bundles it into one classic
          script (<code>out/_denext/desktop-preload.js</code>
          , imports and dynamic imports inlined); a web, iOS or Android export does not carry it.
          The runtime inlines it right after the <code>__denext</code>{" "}
          global, before the page's first script, into every top-level document it serves over the
          memory transport, and adds its <code>sha256</code> hash to a strict CSP's{" "}
          <code>script-src</code>. <code>denext desktop dev</code>{" "}
          bundles it per session (restart the session after editing it).
        </li>
        <li>
          It goes only where the per-launch token goes: not into a frame whose request says so (
          <code>Sec-Fetch-Dest</code>; where the engine omits that header, only a same-origin frame
          could get it), and only on the memory transport (<a href="#desktop-runtime">
            denext&apos;s pinned runtime
          </a>, not dev loopback).
        </li>
        <li>
          <strong>It is trusted app code with the page's privileges.</strong>{" "}
          A webview has no isolated world, so unlike an Electron preload under{" "}
          <code>contextIsolation</code> it shares <code>window</code>{" "}
          with the page: it is a way to run early, not a sandbox.
        </li>
      </ul>

      <h2 id="desktop-deep-links">Deep links and opened files</h2>
      <p>
        <code>desktop.app.deepLinks</code>{" "}
        (<code>["myapp"]</code>) registers URL schemes with the OS (packaging writes them to
        deno.json <code>desktop.app.deepLinks</code>, where <code>deno desktop</code>{" "}
        puts them in the bundle, and to <code>.deno-desktop/app.json</code>{" "}
        for the runtime). Under denext's pinned runtime a link with one of these schemes reaches
        {" "}
        <a href="/docs/mobile#deep-links">
          <code>onDeepLink</code> / <code>useDeepLink</code>
        </a>{" "}
        from{" "}
        <code>denext/mobile</code>, unchanged: the link that started the app (cold start), one
        opened while it runs (macOS), and one a second launch forwards (Windows and Linux, with{" "}
        <code>desktop.app.singleInstance: true</code>{" "}
        — the second process hands its arguments to the first, which comes to the front, and exits).
        The same <code>accept</code>{" "}
        filter and once-only routing apply; the runtime delivers each link once (a cold-start link
        waits for the first subscriber, none is replayed after a reload), and a link whose scheme is
        not declared is dropped.
      </p>
      <p>
        Files opened with the app arrive through <code>onOpenFile</code> / <code>useOpenFile</code>
        {" "}
        as <strong>read-only</strong> picked handles (read with{" "}
        <code>readFile("", {"{ directory: { picked: handle } }"})</code>, which needs the{" "}
        <code>fs</code>{" "}
        capability). Any program of the user can open any path with the app, so a link or a file is
        untrusted input. <code>denext desktop run</code> and <code>dev</code>{" "}
        windows never take the single-instance lock.
      </p>
      <Code lang="ts">
        {`// denext.config.ts → desktop: { app: { deepLinks: ["myapp"], singleInstance: true },
//                               capabilities: { fs: true } }
import { onDeepLink, onOpenFile, readFile } from "denext/mobile";
import { claimDeepLinkScheme, deepLinkSchemeOwner } from "denext/desktop/client";

// Once, at startup (the app shell; useDeepLink / useOpenFile are the hook forms).
// myapp://threads/42 navigates to /threads/42 (route: false leaves it to you).
onDeepLink(({ url, launch }) => console.log(launch ? "launched by" : "opened", url), {
  accept: { schemes: ["myapp"] },
});
onOpenFile(async ({ handle, name }) => {
  openDocument(name, await readFile("", { directory: { picked: handle } }));
});

// Advisory: which app gets myapp: links right now ("self" | "other" | "none").
if ((await deepLinkSchemeOwner("myapp")).owner === "other") {
  // claimDeepLinkScheme must run in the user's click on this banner's button
  showBanner("Open myapp: links in this app", () => claimDeepLinkScheme("myapp"));
}`}
      </Code>
      <p>
        <code>deepLinkSchemeOwner(scheme)</code> (from{" "}
        <code>denext/desktop/client</code>) reports which app the OS hands the scheme to (<code>
          self
        </code>, <code>other</code> with its <code>handler</code> for display, or{" "}
        <code>none</code>), a snapshot any program can change.{" "}
        <code>claimDeepLinkScheme(scheme)</code>{" "}
        takes it over, only from the user&apos;s click (<code>user_activation_required</code>{" "}
        otherwise) and at most once per scheme per launch (<code>claim_limit</code>); a Windows{" "}
        &quot;UserChoice&quot; cannot be overridden (<code>registered: false</code>).
      </p>
      <p id="desktop-second-instance">
        Every second launch also reaches the backend, links or not:{" "}
        <code>runDesktop({"{ onSecondInstance: ({ args, cwd }) => options }"})</code>{" "}
        is called with the launch&apos;s arguments (after the executable) and working directory,
        whether a window is showing or not, and answers a window to open (the{" "}
        <code>windows.open</code> options), or <code>undefined</code>{" "}
        for nothing more. Without it a second launch with no window showing opens what the
        Dock&apos;s reopen would (the most recently closed keyed window, else the main window shown
        again); with a window showing the runtime has already brought it to the front. An extension
        hears the same launches with a static <code>onSecondInstance(event)</code> hook or{" "}
        <code>host.onSecondInstance(fn)</code>, and <code>desktop.ts</code> with{" "}
        <code>app.onSecondInstance(fn)</code> on what <code>runDesktop()</code>{" "}
        resolves with (each returns the unsubscribe). The links and files the launch carried still
        go to <code>onDeepLink</code> / <code>onOpenFile</code>{" "}
        as above. Without denext&apos;s pinned runtime none of these is ever called.
      </p>
      <Code lang="ts">
        {`// desktop.ts — "app --new-window" opens one more window; anything else is left as it is
await runDesktop({
  onSecondInstance: ({ args, cwd }) =>
    args.includes("--new-window") ? { url: \`/?cwd=\${encodeURIComponent(cwd)}\` } : undefined,
});`}
      </Code>

      <h2 id="desktop-security">Security model</h2>
      <p>
        On loopback (during dev) any local process can reach the app's loopback port, so the page's
        only power is one gated bridge, and every request must pass all of: the per-launch token in
        {" "}
        <code>x-denext-desktop-token</code>, an <code>Origin</code> exactly equal to the window's,
        {" "}
        <code>content-type: application/json</code>{" "}
        (a foreign page cannot send that cross-origin without a preflight, which denext&apos;s
        bridge refuses with a 403 and no CORS grant), and <code>POST</code>{" "}
        for calls. Then the capability allowlist, then the method's input schema. There are no
        bridge endpoints outside the desktop runtime, and off desktop the page never requests one.
      </p>
      <ul>
        <li>
          <strong>With a stable app origin.</strong>{" "}
          Under the denext-pinned runtime the page is served in-process, with no loopback port for
          HTTP. The gates then trust a request only when it arrived over that in-process transport
          (as <code>Deno.serve</code>{" "}
          reports it, never from the URL, which a client can forge) and carries the token; an{" "}
          <code>Origin</code>, when present, must be the app origin exactly, and a request without
          one is accepted only over the in-process transport. A WebSocket upgrade must carry the
          relay's per-launch token and the app origin. The runtime's relay checks both, and the app
          checks the origin again. The runtime marks a request from another origin's document (
          <code>x-deno-desktop-cross-origin</code>, as far as the engine reports <code>Origin</code>
          {" "}
          / <code>Sec-Fetch-Site</code>), and no <code>/_denext/desktop/*</code>{" "}
          endpoint serves a marked request. The window's native JS bridge serves only the app origin
          (<code>desktop.app.bridgeOrigins</code>{" "}
          adds others), and the window itself loads no other origin (the{" "}
          <a href="#desktop-app-origin">navigation guard</a>;{" "}
          <code>desktop.app.allowedNavigationOrigins</code>{" "}
          adds others). The runtime is detected at startup from{" "}
          <code>DENO_DESKTOP_APP_ORIGIN</code>; without it the loopback rules above apply unchanged.
        </li>
        <li>
          <strong>The token and the page.</strong>{" "}
          denext injects the token into the top-level document. A frame whose request says so (
          <code>Sec-Fetch-Dest</code>) gets none; where the engine omits that header, the{" "}
          <code>Origin</code>{" "}
          check still holds, so only a same-origin frame could get it. It is injected behind a
          hash-based CSP and stripped before anything is proxied. It is per launch and never leaves
          the machine. But any script running in the page can read it: an XSS in your UI can use
          every capability you enabled. Keep the strict CSP, do not load remote scripts into the
          window, and enable only what you use.
        </li>
        <li>
          <strong>Permissions are honest about their reach.</strong>{" "}
          The baked flags are least-privilege guardrails: checks inside Deno&apos;s APIs, not an OS
          sandbox (see <a href="/docs/permissions">Permissions</a>). <code>fs</code> and{" "}
          <code>sqlite</code> stay inside the app's folders. <code>dialogs</code>{" "}
          needs unscoped read and write, because Deno bakes permissions at build time and the user
          picks paths at run time; the runtime narrows file calls to the paths picked this session.
          {" "}
          <code>--allow-run</code> and <code>--allow-ffi</code> (<code>shell</code>,{" "}
          <code>keep-awake</code>, <code>secure-store</code>, <code>dialogs</code> — whose{" "}
          <code>osascript</code> / <code>powershell.exe</code>{" "}
          are script interpreters — and your extensions) are full trust: that program or library can
          do anything the user can. The clipboard, global shortcuts, launch at login, notifications
          and deep-link capabilities need an unscoped <code>--allow-sys</code>{" "}
          under the pinned runtime, which also lets the app read every system-information API.
        </li>
        <li>
          <strong>Errors carry codes, not internals.</strong>{" "}
          A failure reaches the page as a code and a short message; arguments, paths from the
          handler's stack, and the token never appear in it.
        </li>
      </ul>

      <h3 id="desktop-baked-permissions">The permissions a package bakes</h3>
      <p>
        The package scripts derive the binary&apos;s <code>--allow-*</code>{" "}
        flags from the config, never{" "}
        <code>-A</code>: loopback networking, read and the environment as the baseline, plus what
        the enabled capabilities, sidecars, the updater and <code>desktop.extraPermissions</code>
        {" "}
        need. The app&apos;s own folders (the <code>fs</code>, <code>sqlite</code> and{" "}
        <code>updates</code> capabilities, a sidecar&apos;s log file, the UI overlay&apos;s{" "}
        <code>ui-updates</code>) have a per-user path that is only known on the user&apos;s machine,
        so a binary that writes there is baked an unscoped <code>--allow-write</code>.
      </p>
      <p>
        Under denext&apos;s Deno Desktop runtime, an app with <code>desktop.app.identifier</code>
        {" "}
        is baked those writes as the folders themselves: <code>$DENO_DESKTOP_DATA</code> (and{" "}
        <code>$DENO_DESKTOP_DATA/logs</code>, <code>$DENO_DESKTOP_DATA/ui-updates</code>) and{" "}
        <code>$DENO_DESKTOP_CACHE</code>, which the runtime expands at launch to the app&apos;s data
        folder (<code>~/Library/Application Support/&lt;id&gt;</code> on macOS,{" "}
        <code>%APPDATA%\&lt;id&gt;</code> on Windows, <code>$XDG_DATA_HOME/&lt;id&gt;</code>{" "}
        on Linux) and cache folder. The token counts only at the start of a value, a value with a
        {" "}
        <code>..</code>{" "}
        component is dropped, and with no folder to expand to the entry is dropped rather than
        widened. In <code>desktop.extraPermissions.write</code>, <code>$APPDATA/…</code> and{" "}
        <code>$CACHE/…</code>{" "}
        become those tokens and an absolute path is kept as written. A write that has no token (a
        picked path under <code>dialogs</code>, <code>$DOCUMENTS</code> in{" "}
        <code>fs</code>, a relative path) keeps the unscoped <code>--allow-write</code>
        . Code of the app that writes anywhere else needs that path in{" "}
        <code>desktop.extraPermissions.write</code>. The runtime reads the identifier from the
        binary, which denext&apos;s Deno writes when it compiles the app.
      </p>

      <h3 id="desktop-strict-permissions">Strict permissions</h3>
      <p>
        By default the binary can read any file and every environment variable (
        <code>--allow-read</code>, <code>--allow-env</code>
        ). <code>desktop.permissions: &quot;strict&quot;</code>{" "}
        narrows both, under denext&apos;s Deno Desktop runtime in an app with{" "}
        <code>desktop.app.identifier</code>. It never falls back to the unscoped grants:{" "}
        <code>denext desktop package</code>{" "}
        fails, naming the reason and the fix, when the identifier is missing or the runtime cannot
        scope them (a runtime without strict-permission support, or a local{" "}
        <code>DENEXT_DESKTOP_RUNTIME_DIR</code> build). <code>denext desktop run</code> and{" "}
        <code>dev</code>, which build a local test copy, print a warning and bake the default
        instead.
      </p>
      <ul>
        <li>
          <code>--allow-read</code> covers the app&apos;s data and cache folders (
          <code>$DENO_DESKTOP_DATA</code>, <code>$DENO_DESKTOP_CACHE</code>
          ), the folders the capabilities read and{" "}
          <code>desktop.extraPermissions.read</code>. The embedded files are always readable. A read
          with no folder token (<code>$APPDATA</code>,{" "}
          <code>$CACHE</code>) that is not an absolute path fails the build, naming the entry: a
          capability that reads a path picked at run time (<code>dialogs</code>),{" "}
          <code>$DOCUMENTS</code> in <code>fs</code>
          , a relative path or a <code>&quot;*&quot;</code>{" "}
          entry. An app that reads picked files or files the OS opens with it keeps the default
          mode.
        </li>
        <li>
          <code>--allow-env</code>{" "}
          covers the variables denext&apos;s desktop runtime reads (its own settings,{" "}
          <code>HOME</code>, <code>APPDATA</code>, <code>XDG_*</code>, the proxy variables,{" "}
          <code>PORT</code>, …) plus the ones the app declares in{" "}
          <code>desktop.permissions.env</code> or <code>desktop.extraPermissions.env</code>
          . Every variable the app&apos;s own code reads, its <code>NEXT_PUBLIC_*</code> ones,{" "}
          <code>SESSION_SECRET</code>{" "}
          and a module sidecar&apos;s included, must be declared: an undeclared read throws{" "}
          <code>NotCapable</code>. A <code>&quot;*&quot;</code>{" "}
          entry fails the build. The packaging tools&apos; signing and credential variables (
          <code>DENEXT_WINDOWS_CERT*</code>, <code>DENEXT_OTA_SIGNING_KEY</code>,{" "}
          <code>DENEXT_NOTARY_*</code>, <code>DENEXT_CODESIGN_IDENTITY</code>, any{" "}
          <code>*_TOKEN</code> / <code>*_SECRET</code> / <code>*_PASSWORD</code> /{" "}
          <code>*_KEY</code>
          ) are never in the list, so the app can&apos;t read a signing key from the environment of
          the machine that tests it. A granted name can also be set (<code>Deno.env.set</code>
          ), the listed <code>PATH</code> and <code>DENO_DIR</code>{" "}
          included, as under the default mode.
        </li>
        <li>
          A program sidecar (<code>run.exec</code>) and <code>loginShellEnv</code>{" "}
          start a child with the app&apos;s whole environment, which a scoped{" "}
          <code>--allow-env</code>{" "}
          cannot read, so a config with either is refused in strict mode. A module sidecar&apos;s
          {" "}
          <code>spawnSelf()</code> copies the whole environment too; pass it an <code>env</code>
          {" "}
          of its own.
        </li>
        <li>
          <code>run: {'{ module, mode: "worker" }'}</code>{" "}
          runs a TypeScript or JavaScript module in-process as a Deno module <code>Worker</code>
          {" "}
          instead of spawning a child OS process (ideal for lightweight local background workers or
          embedded services without subprocess overhead). The host delivers the bootstrap payload
          over structured <code>postMessage</code> (never env or argv), and enforces fail-closed
          {" "}
          <code>Worker.deno.permissions</code> scoping (<code>strictPermissions</code> defaults to
          {" "}
          <code>true</code>, omitted <code>permissions.read</code> defaults to{" "}
          <code>false</code>, and wildcard <code>netListen: [&quot;*&quot;]</code>{" "}
          without outbound wildcard net is refused). Inside the worker, import{" "}
          <code>onWorkerSidecarBootstrap</code> or <code>readWorkerSidecarBootstrap</code> from{" "}
          <code>denext/desktop/sidecar-worker</code>{" "}
          to receive the port, secrets and lifecycle hooks (<code>control.ready()</code> and{" "}
          <code>control.onStop()</code>). Note that <code>mode: &quot;worker&quot;</code>{" "}
          cannot be combined with <code>nodeModules</code>{" "}
          (use the default subprocess mode for native Node-API addons).
        </li>
      </ul>
      <Code lang="ts">
        {`// sidecar/indexer.ts (run: { module: "./sidecar/indexer.ts", mode: "worker" })
import { onWorkerSidecarBootstrap } from "denext/desktop/sidecar-worker";

onWorkerSidecarBootstrap(async (boot, control) => {
  const server = Deno.serve({ hostname: "127.0.0.1", port: boot.port }, handleRequest);
  control.ready();
  control.onStop(() => server.shutdown());
});`}
      </Code>
      <Code lang="ts">
        {`// denext.config.ts
desktop: {
  app: { identifier: "com.example.notes" },
  permissions: { mode: "strict", env: ["NOTES_API_URL"] }, // or permissions: "strict"
},`}
      </Code>

      <h2 id="desktop-react-native">React Native on desktop</h2>
      <p>
        A <a href="/docs/react-native">React Native / Expo app</a> (<code>reactNative: true</code>,
        {" "}
        <code>mode: "spa"</code>) runs in a Deno Desktop window like any SPA:{" "}
        <code>denext desktop run</code>{" "}
        exports it (react-native-web renders it to the DOM) and opens it natively, and{" "}
        <code>denext desktop package</code> ships it. The platform APIs are the{" "}
        <code>denext/mobile</code>{" "}
        ones above, so one component tree persists to the OS keychain on desktop (with the desktop
        runtime and the <code>secure-store</code>{" "}
        capability), the iOS Keychain in the Capacitor shell, and IndexedDB on the web. See{" "}
        <a href="https://github.com/Brainwires/denext/tree/main/examples/rn-desktop">
          <code>examples/rn-desktop</code>
        </a>.
      </p>
      <ul>
        <li>
          <code>Platform.OS</code> stays <code>"web"</code>{" "}
          in the window, on purpose: react-native-web and RN libraries choose their DOM code paths
          from it. Tell desktop apart with <code>Platform.constants.denextDesktop</code> (and{" "}
          <code>Platform.constants.os</code>: <code>"macos"</code>, <code>"windows"</code> or{" "}
          <code>"linux"</code>, when the runtime reports it) or <code>runtimePlatform()</code> from
          {" "}
          <code>denext/mobile</code>. Without a <code>web</code> key, <code>Platform.select</code>
          {" "}
          picks the host OS key (<code>macos</code>, <code>windows</code>,{" "}
          <code>linux</code>) in the window, then <code>default</code>.
        </li>
        <li>
          Coming from <code>react-native-windows</code> or{" "}
          <code>react-native-macos</code>: shared RN code runs; their C++, C# and Objective-C native
          modules do not. Rewrite a native module as a{" "}
          <a href="#desktop-extensions">desktop extension</a>{" "}
          (the TurboModule's methods become schema-typed methods; its events become{" "}
          <code>onDesktopEvent</code>).
        </li>
      </ul>
      <p>
        In React Native mode an import of <code>react-native-windows</code> or{" "}
        <code>react-native-macos</code> resolves to <code>react-native</code>{" "}
        (react-native-web with the shell overlay) plus what the package adds, so the real packages
        are never read or needed. A deep <code>Libraries/</code> import resolves as the same{" "}
        <code>react-native</code> path.
      </p>
      <p>
        An app written for one desktop package usually imports <code>react-native</code>{" "}
        and lets Metro swap in the desktop build. Do the same with{" "}
        <code>reactNative: {"{"} desktopPackage: "react-native-macos" {"}"}</code> (or{" "}
        <code>"react-native-windows"</code>): a bare <code>react-native</code>{" "}
        import in your own source then resolves as that package, with its <code>View</code>{" "}
        props and components, while <code>node_modules</code> keep plain <code>react-native</code>.
        {" "}
        <code>denext migrate --from expo</code>{" "}
        writes it when the app depends on one of the two packages (on both, it leaves the choice
        commented).
      </p>
      <table class="table">
        <thead>
          <tr>
            <th>Package API</th>
            <th>In React Native mode</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <code>Flyout</code>, <code>Popup</code> (Windows)
            </td>
            <td>
              A popover over react-native-web's <code>Modal</code> while{" "}
              <code>isOpen</code>, against <code>target</code>{" "}
              (an element or a ref; centred without one) at <code>placement</code>{" "}
              with the offsets; a tap outside (<code>isLightDismissEnabled</code>) or Escape calls
              {" "}
              <code>onDismiss</code>
            </td>
          </tr>
          <tr>
            <td>
              <code>Glyph</code> (Windows)
            </td>
            <td>
              A <code>Text</code> of <code>glyph</code> at{" "}
              <code>emSize</code>, in the font family named by the <code>fontUri</code>{" "}
              <code>#fragment</code>
            </td>
          </tr>
          <tr>
            <td>
              <code>AppTheme</code> (Windows)
            </td>
            <td>
              High contrast from <code>forced-colors</code>, its palette as CSS system colors, and
              {" "}
              <code>highContrastChanged</code>; light and dark are <code>Appearance</code>
            </td>
          </tr>
          <tr>
            <td>
              <code>supportKeyboard</code>, <code>EventPhase</code> (Windows)
            </td>
            <td>The component itself; the phase constants</td>
          </tr>
          <tr>
            <td>
              <code>DynamicColorMacOS</code>, <code>ColorWithSystemEffectMacOS</code> (macOS)
            </td>
            <td>
              A light / dark CSS color (as <code>DynamicColorIOS</code>); a CSS{" "}
              <code>color-mix()</code> per effect. <code>PlatformColor</code>{" "}
              knows the NSColor and Windows system color names
            </td>
          </tr>
          <tr>
            <td>
              <code>View</code> props
            </td>
            <td>
              <code>tooltip</code> → <code>title</code>; <code>onDoubleClick</code> → a{" "}
              <code>dblclick</code> listener; <code>keyDownEvents</code> / <code>keyUpEvents</code>
              {" "}
              / <code>validKeysDown</code>{" "}
              → a key filter (listed keys are handled; macOS passes only those to{" "}
              <code>onKeyDown</code>, Windows every key); <code>enableFocusRing</code> → the{" "}
              <code>:focus-visible</code>{" "}
              ring. In a Deno Desktop window (denext&apos;s pinned runtime):{" "}
              <code>mouseDownCanMoveWindow</code>{" "}
              → a window drag region (<code>makeWindowDraggable</code>); <code>allowsVibrancy</code>
              {" "}
              → the window&apos;s macOS vibrancy; <code>draggedTypes</code>{" "}
              (<code>"fileUrl"</code>) → <code>onDragEnter</code> / <code>onDragLeave</code> /{" "}
              <code>onDrop</code> with read-only handles (the DOM&apos;s{" "}
              <code>File</code>s in a browser). <code>acceptsFirstMouse</code>{" "}
              → accepted, with a dev warning
            </td>
          </tr>
        </tbody>
      </table>
      <p>
        The desktop <code>View</code> props apply to a <code>View</code>{" "}
        imported from the desktop package; one imported from <code>react-native</code>{" "}
        is react-native-web's. <code>deno task parity:native -- desktop</code>{" "}
        checks both aliases against the pinned packages (react-native-windows 0.84.0,
        react-native-macos 0.81.9).
      </p>

      <h2 id="mobile-capacitor">Mobile (Capacitor)</h2>
      <p>
        The iOS/Android material moved to its own page,{" "}
        <a href="/docs/mobile">Mobile (Capacitor)</a>. Each section keeps its anchor there:
      </p>
      <ul>
        <li id="live-reload-on-a-device">
          <a href="/docs/mobile#live-reload-on-a-device">Live reload on a device</a>
        </li>
        <li id="the-denextmobile-runtime">
          <a href="/docs/mobile#the-denextmobile-runtime">
            The <code>denext/mobile</code> runtime
          </a>
        </li>
        <li id="native-capabilities">
          <a href="/docs/mobile#native-capabilities">Native capabilities</a>
        </li>
        <li id="context-menus">
          <a href="/docs/mobile#context-menus">Context menus</a>
        </li>
        <li id="deep-links">
          <a href="/docs/mobile#deep-links">Deep links</a>
        </li>
        <li id="auth-sessions">
          <a href="/docs/mobile#auth-sessions">Auth sessions</a>
        </li>
        <li id="push-notifications">
          <a href="/docs/mobile#push-notifications">Push notifications</a>
        </li>
        <li id="app-extensions">
          <a href="/docs/mobile#app-extensions">App extensions</a>
        </li>
        <li id="over-the-air-ui-updates">
          <a href="/docs/mobile#over-the-air-ui-updates">Over-the-air UI updates</a>
        </li>
        <li id="native-fingerprint">
          <a href="/docs/mobile#native-fingerprint">Native fingerprint</a>
        </li>
        <li id="building-in-ci">
          <a href="/docs/mobile#building-in-ci">Building in CI</a>
        </li>
      </ul>

      <h2>Environment variables</h2>
      <ul>
        <li>
          <code>DENEXT_CODESIGN_IDENTITY</code> — the{" "}
          <code>"Developer ID Application: … (TEAMID)"</code>{" "}
          identity. Omit for an ad-hoc, local-only build.
        </li>
        <li>
          <code>DENEXT_NOTARY_PROFILE</code> — a <code>notarytool store-credentials</code>{" "}
          profile name. Set (with a real identity) to notarize + staple.
        </li>
        <li>
          <code>DENEXT_ENTITLEMENTS</code> — path to an entitlements <code>.plist</code>{" "}
          (optional; the main executable&apos;s JIT keys are merged in, see{" "}
          <a href="#desktop-macos-jit-entitlements">the defaults</a>).
        </li>
        <li>
          <code>DENEXT_PROVISIONING_PROFILE</code> — a <code>.provisionprofile</code>{" "}
          to embed, overriding <code>desktop.macos.provisioningProfile</code>{" "}
          (<a href="#desktop-macos-profile">provisioning profile and restricted entitlements</a>).
        </li>
        <li>
          <code>DENEXT_INSTALLER_IDENTITY</code> — a{" "}
          <code>"Developer ID Installer: … (TEAMID)"</code> identity that signs the macOS{" "}
          <code>.pkg</code> (unsigned without it).
        </li>
        <li>
          <code>DENEXT_WINDOWS_CERT</code> — a code-signing <code>.pfx</code>{" "}
          for Authenticode: every PE file in the bundle (the <code>.exe</code>,{" "}
          <code>&lt;App&gt;.dll</code>,{" "}
          <code>WebView2Loader.dll</code>, the app-local VC++ runtime, CEF&apos;s DLLs and helpers,
          any <code>.node</code>, found by their header, third-party ones included), then the{" "}
          <code>.msi</code>. A full-app update of a signed app is refused unless every PE file in it
          carries the running app&apos;s signature. Unset, nothing is signed; set, the run fails
          where <code>signtool</code> is not on <code>PATH</code>{" "}
          rather than ship an unsigned app (<code>--no-sign</code> builds unsigned on purpose).{" "}
          <code>DENEXT_WINDOWS_CERT_THUMBPRINT</code>{" "}
          names a certificate in the Windows store instead of a <code>.pfx</code>.{" "}
          <code>DENEXT_WINDOWS_CERT_PASSWORD</code> is its password (redacted from errors) and{" "}
          <code>DENEXT_SIGN_TIMESTAMP_URL</code>{" "}
          an RFC 3161 timestamp server (default DigiCert&apos;s). A CEF app must be signed with a
          certificate the target machines trust (a CA-issued code-signing certificate): CEF&apos;s
          bootstrap checks the executable&apos;s Authenticode chain with WinVerifyTrust and exits at
          launch with a FATAL error when it does not chain to a trusted root, so a self-signed test
          certificate makes an app that starts nowhere but where that certificate is trusted. The
          package script warns when this machine does not trust the signed executable, and{" "}
          <code>denext desktop doctor</code> checks the certificate itself; build with{" "}
          <code>--no-sign</code>{" "}
          to test locally (an unsigned CEF app starts). The closing note names what the target
          needs: the Microsoft Edge WebView2 runtime for a webview build, nothing of the kind for a
          CEF build (it ships Chromium).
        </li>
        <li>
          <code>DENEXT_APP_NAME</code> — output base name (defaults to <code>desktop.app.name</code>
          {" "}
          from <code>denext.config.ts</code>, else from <code>deno.json</code>).
        </li>
        <li>
          <code>DENEXT_OTA_SIGNING_KEY</code> — the private signing key for{" "}
          <code>denext ota manifest --sign</code> and{" "}
          <code>denext desktop publish-update</code>, in place of <code>--key</code>.
        </li>
        <li>
          <code>DENEXT_DESKTOP_RUNTIME</code>, <code>DENEXT_DESKTOP_RUNTIME_DIR</code>,{" "}
          <code>DENEXT_DESKTOP_RUNTIME_VERIFY</code>, <code>DENEXT_DESKTOP_RUNTIME_ATTEST</code>
          {" "}
          — which Deno Desktop runtime builds the app and how it is checked; see{" "}
          <a href="/docs/desktop-runtime#how-it-works">the runtime page</a>.
        </li>
      </ul>

      <Callout kind="note">
        Signing and notarization shell out to <code>codesign</code> and{" "}
        <code>xcrun notarytool</code>, so macOS packaging (<code>
          denext desktop package
        </code>{" "}
        with{" "}
        <code>--target-os macos</code>, the default on a Mac) must run on a macOS host — even when
        cross-compiling to the other Mac architecture. Linux bundles cross-build from any OS (<code>
          --target-os linux
        </code>). Windows packages from any OS with{" "}
        <code>denext desktop package --target-os windows</code> (the scaffolded{" "}
        <code>scripts/package-windows.ts</code> / <code>desktop:package:windows</code>{" "}
        task, on denext&apos;s pinned runtime from any host). The <code>.msi</code>{" "}
        needs WiX 5 and Authenticode needs{" "}
        <code>signtool</code>, both on a Windows host: elsewhere the default <code>.msi</code>{" "}
        falls back to a <code>.zip</code>{" "}
        per architecture, and a certificate in the environment fails the run unless it is given{" "}
        <code>--no-sign</code>{" "}
        (an unsigned build is then on purpose). On Windows both are signed when{" "}
        <code>DENEXT_WINDOWS_CERT</code> (+ <code>DENEXT_WINDOWS_CERT_PASSWORD</code>, optional{" "}
        <code>DENEXT_SIGN_TIMESTAMP_URL</code>) or <code>DENEXT_WINDOWS_CERT_THUMBPRINT</code>{" "}
        is set.
      </Callout>
    </DocsShell>
  );
}
