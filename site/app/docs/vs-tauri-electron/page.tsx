import { Callout, Code, DocsShell } from "../../../components/ui.tsx";

export const metadata = {
  title: "denext vs Tauri vs Electron",
  description:
    "Objective comparison of denext (WebView + CEF) vs Tauri 2.x vs Electron 45+: architecture, language, bundle size, startup, memory, binary IPC, OS kernel sandboxing, auto-updates, migration, and reproducible host benchmarks.",
};

export default function VsTauriElectron() {
  return (
    <DocsShell
      active="vs-tauri-electron"
      title="denext vs Tauri vs Electron"
      lead="An objective architectural and performance comparison of denext's desktop target (system WebView and optional CEF) against Tauri 2.x and Electron 45+, backed by reproducible benchmarks you can run on your own machine."
    >
      <p>
        All three frameworks let you ship a web UI as a native macOS, Windows, and Linux desktop
        application. Where they diverge is the <strong>backend runtime</strong>,{" "}
        <strong>rendering engine choice</strong>,{" "}
        <strong>security boundary</strong>, and whether the desktop app shares the same codebase
        with your web and mobile targets.
      </p>

      <h2>The short answer</h2>
      <ul>
        <li>
          <strong>Choose denext</strong> when you want <strong>one TypeScript codebase</strong>{" "}
          across web (SSR/SPA), iOS/Android, and desktop; full <strong>Node.js 26.15.1</strong>{" "}
          API compatibility without maintaining a separate Rust backend; system WebView by default
          with an opt-in <strong>CEF</strong>{" "}
          backend when pixel-identical Chromium rendering matters; and first-party OS{" "}
          <a href="/docs/kernel-sandbox">kernel sandboxing</a> and signed updates out of the box.
        </li>
        <li>
          <strong>Choose Tauri 2.x</strong>{" "}
          when your team is already productive in Rust, wants the smallest possible standalone
          installer (&lt;10 MB), and does not need a full Node.js / TypeScript server runtime inside
          the desktop process.
        </li>
        <li>
          <strong>Choose Electron 45+</strong>{" "}
          when your app depends deeply on Chromium-only internal APIs (e.g. Chrome extensions,
          legacy <code>BrowserView</code>/<code>WebContentsView</code>{" "}
          plugins) or an existing large Electron-specific plugin ecosystem.
        </li>
      </ul>

      <h2>Side-by-side comparison</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Dimension</th>
              <th>denext (WebView)</th>
              <th>denext (CEF)</th>
              <th>Tauri 2.x</th>
              <th>Electron 45+</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>
                <strong>Backend language &amp; runtime</strong>
              </td>
              <td>TypeScript / JS on denext&apos;s Deno runtime (Node.js 26.15.1 compat)</td>
              <td>TypeScript / JS on denext&apos;s Deno runtime (Node.js 26.15.1 compat)</td>
              <td>Rust core + JS frontend (no embedded Node runtime)</td>
              <td>Node.js main process + JS/TS renderer</td>
            </tr>
            <tr>
              <td>
                <strong>Rendering engine</strong>
              </td>
              <td>OS WebView (WKWebView, WebView2, WebKitGTK)</td>
              <td>Bundled CEF (Chromium Embedded Framework)</td>
              <td>OS WebView (WKWebView, WebView2, WebKitGTK)</td>
              <td>Bundled Chromium</td>
            </tr>
            <tr>
              <td>
                <strong>Typical installer size</strong>
              </td>
              <td>~18–30 MB (includes self-contained Deno runtime)</td>
              <td>~95–130 MB (includes CEF + Deno runtime)</td>
              <td>~3–10 MB (compiled Rust binary + WebView)</td>
              <td>~85–150+ MB (bundled Chromium + Node.js)</td>
            </tr>
            <tr>
              <td>
                <strong>Cold start &amp; idle RAM</strong>
              </td>
              <td>Fast cold start; low idle RAM (~45–90 MB, shared OS WebView)</td>
              <td>Chromium-class startup; ~120–200 MB idle RAM</td>
              <td>Fastest cold start; lowest idle RAM (~30–65 MB)</td>
              <td>Slower cold start; ~140–250+ MB idle RAM across multi-process Chromium</td>
            </tr>
            <tr>
              <td>
                <strong>IPC &amp; binary payloads</strong>
              </td>
              <td>Typed bridge + zero-copy binary framing &amp; custom-scheme streaming</td>
              <td>Typed bridge + zero-copy binary framing &amp; custom-scheme streaming</td>
              <td>Typed Rust commands + Tauri v2 raw binary channels</td>
              <td>Structured clone over Chromium Mojo IPC</td>
            </tr>
            <tr>
              <td>
                <strong>Security &amp; sandboxing</strong>
              </td>
              <td>
                Least-privilege Deno permissions + <code>desktop.capabilities</code> allowlist + OS
                {" "}
                <a href="/docs/kernel-sandbox">kernel sandbox</a>{" "}
                (Seatbelt / Landlock+seccomp / AppContainer) + custom-scheme origin isolation
              </td>
              <td>
                Same Deno permissions + capability allowlist + kernel sandbox + per-app CEF profile
                isolation
              </td>
              <td>Fine-grained capability ACLs + CSP + Rust memory safety</td>
              <td>
                <code>contextIsolation</code>{" "}
                + Chromium renderer sandbox (main process runs unsandboxed Node.js by default)
              </td>
            </tr>
            <tr>
              <td>
                <strong>Auto-updater</strong>
              </td>
              <td>
                Built-in signed full-app updates (<code>denext/desktop/updater</code>) + signed
                over-the-air UI updates (<code>denext/updates</code>)
              </td>
              <td>Same signed full-app + OTA UI update pipeline</td>
              <td>
                First-party <code>tauri-plugin-updater</code> (signed bundles)
              </td>
              <td>
                <code>autoUpdater</code> / <code>electron-updater</code>{" "}
                (requires external signing &amp; server wiring)
              </td>
            </tr>
            <tr>
              <td>
                <strong>Code sharing (Web + Mobile + Desktop)</strong>
              </td>
              <td>
                Single App Router / SPA codebase ships to Web,{" "}
                <a href="/docs/mobile">iOS &amp; Android</a>, and{" "}
                <a href="/docs/desktop">Desktop</a>
              </td>
              <td>Same unified codebase; flip one config flag to switch WebView ↔ CEF</td>
              <td>Frontend shared; backend logic must be rewritten in Rust (mobile via Tauri 2)</td>
              <td>Desktop only (separate stack needed for SSR web and mobile)</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h2>Architecture &amp; rendering backend choice</h2>
      <p>
        With{" "}
        <a href="/docs/desktop-runtime">denext&apos;s Deno Desktop runtime</a>, you do not have to
        bet your entire project on a single rendering engine up front. By default,{" "}
        <code>denext desktop package</code>{" "}
        embeds your exported app into the native OS WebView (WKWebView on macOS, WebView2 on
        Windows, WebKitGTK on Linux) so installers stay small and memory stays lean. If your app
        requires identical Chromium DevTools, WebGPU/Canvas behavior, or consistent CSS across older
        Linux distros, switch to the <strong>CEF backend</strong>{" "}
        without changing a single line of application code.
      </p>
      <p>
        Unlike Electron — where the main process executes with full unrestricted OS privileges in
        Node.js — denext derives least-privilege Deno permissions directly from{" "}
        <code>desktop.capabilities</code> in <code>denext.config.ts</code>{" "}
        and enforces OS-level kernel confinement when <code>--kernel-sandbox=enforce</code>{" "}
        is enabled.
      </p>

      <h2>Measured host snapshot</h2>
      <p>
        Every number below was measured directly on <strong>2026-12-24</strong> by{" "}
        <code>scripts/bench/run.ts</code> on an <strong>Apple M5 Pro</strong>{" "}
        (18 cores, 24 GB unified memory, macOS 27.2.1 / <code>darwin/aarch64</code>) running{" "}
        <code>denext 5.0 pinned runtime (Brainwires)</code>{" "}
        (V8 15.9.128.65-rusty, TypeScript 6.0.3) alongside same-host{" "}
        <strong>Node.js v26.14.0</strong>.
      </p>

      <h3>Core runtime, SSR, routing &amp; build</h3>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Workload</th>
              <th class="align-right">Throughput</th>
              <th class="align-right">p50</th>
              <th class="align-right">p95</th>
              <th class="align-right">p99</th>
              <th>Notes</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>JSX tree creation (50-row dashboard)</td>
              <td class="align-right">65,811 ops/s</td>
              <td class="align-right">15.2 us</td>
              <td class="align-right">52.0 us</td>
              <td class="align-right">106.0 us</td>
              <td>Header + 4 KPI cards + 50 rows (40 samples)</td>
            </tr>
            <tr>
              <td>
                SSR <code>renderToString</code> (50 rows)
              </td>
              <td class="align-right">13,000 ops/s</td>
              <td class="align-right">76.9 us</td>
              <td class="align-right">103.3 us</td>
              <td class="align-right">121.3 us</td>
              <td>16.9 KB escaped HTML output (40 samples)</td>
            </tr>
            <tr>
              <td>Router match (151 routes)</td>
              <td class="align-right">5,302,705 ops/s</td>
              <td class="align-right">189 ns</td>
              <td class="align-right">311 ns</td>
              <td class="align-right">514 ns</td>
              <td>Static, dynamic, catch-all &amp; API</td>
            </tr>
            <tr>
              <td>In-process API route handler</td>
              <td class="align-right">44,806 ops/s</td>
              <td class="align-right">22.3 us</td>
              <td class="align-right">39.6 us</td>
              <td class="align-right">46.8 us</td>
              <td>
                Full <code>createApp()</code> pipeline
              </td>
            </tr>
            <tr>
              <td>In-process SSR page route</td>
              <td class="align-right">9,880 ops/s</td>
              <td class="align-right">101.2 us</td>
              <td class="align-right">179.5 us</td>
              <td class="align-right">349.2 us</td>
              <td>Layout + 20-row dashboard SSR</td>
            </tr>
            <tr>
              <td>Denext runtime cold start (boot + SSR)</td>
              <td class="align-right">19.5 ops/s</td>
              <td class="align-right">51.22 ms</td>
              <td class="align-right">52.83 ms</td>
              <td class="align-right">52.91 ms</td>
              <td>7 runs; same-host Node.js v26.14.0 bare start: 72.67 ms p50</td>
            </tr>
            <tr>
              <td>Client bundle + app build (minimal fixture)</td>
              <td class="align-right">1.81 ops/s</td>
              <td class="align-right">550.99 ms</td>
              <td class="align-right">803.72 ms</td>
              <td class="align-right">826.18 ms</td>
              <td>Layout + page + client island (112 KB raw JS)</td>
            </tr>
          </tbody>
        </table>
      </div>

      <h3>Binary framing vs Base64-JSON IPC throughput</h3>
      <p>
        Traditional WebView bridges serialize binary buffers (files, thumbnails, audio frames,
        SQLite blobs) into Base64 inside JSON envelopes. Framing raw <code>Uint8Array</code>{" "}
        payloads with a 12-byte binary header and zero-copy subarray decode eliminates encoding and
        GC overhead — delivering <strong>10.4x–35.9x higher throughput</strong>{" "}
        on the same runtime (and same-host Node.js v26.14.0 measured 187,427 ops/s binary vs 22,825
        ops/s Base64-JSON at 64 KB, an 8.2x speedup):
      </p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th class="align-right">Payload size</th>
              <th class="align-right">Binary framing (p50 / MB/s)</th>
              <th class="align-right">Base64 JSON (p50 / MB/s)</th>
              <th class="align-right">Speedup</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="align-right">1.0 KB</td>
              <td class="align-right">328 ns / 2,980.9 MB/s</td>
              <td class="align-right">3.4 us / 286.4 MB/s</td>
              <td class="align-right">
                <strong>10.41x</strong>
              </td>
            </tr>
            <tr>
              <td class="align-right">64.0 KB</td>
              <td class="align-right">5.4 us / 11,494.3 MB/s</td>
              <td class="align-right">116.6 us / 536.0 MB/s</td>
              <td class="align-right">
                <strong>21.45x</strong>
              </td>
            </tr>
            <tr>
              <td class="align-right">256.0 KB</td>
              <td class="align-right">12.6 us / 19,873.1 MB/s</td>
              <td class="align-right">452.1 us / 553.0 MB/s</td>
              <td class="align-right">
                <strong>35.94x</strong>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <Callout kind="note">
        <p>
          Installer size and idle RAM figures for Tauri and Electron reflect typical production
          builds on desktop OSes and vary by native dependencies. Core runtime, cold-start, build,
          and IPC numbers above are exact host measurements from{" "}
          <code>benchmarks/results.json</code>; external tool adapters (<code>node</code>,{" "}
          <code>bun</code>, <code>next</code>, <code>tauri</code>,{" "}
          <code>electron</code>) run automatically whenever those binaries are present on your{" "}
          <code>PATH</code>.
        </p>
      </Callout>

      <h2>Migrating from Electron or Tauri</h2>
      <p>
        denext provides automated migration scaffolding so you can evaluate your existing desktop
        app on denext without rewriting your UI or throwing away existing Node.js packages:
      </p>
      <Code lang="sh">
        {`# Preview migration changes without modifying files
denext migrate --from electron --check
denext migrate --from tauri --check

# Apply migration: generates deno.json, denext.config.ts, desktop.ts, and packaging scripts
denext migrate --from electron
denext migrate --from tauri`}
      </Code>
      <ul>
        <li>
          <strong>From Electron:</strong> <code>BrowserWindow</code> options map to{" "}
          <code>desktop</code> config + <code>denext/desktop/window</code>;{" "}
          <code>ipcMain</code>/<code>ipcRenderer</code> handlers move to typed{" "}
          <code>denext/desktop</code> bridges or local <code>defineApi</code> routes;{" "}
          <code>electron-updater</code> becomes signed <code>denext/desktop/updater</code>{" "}
          (plus instant UI-only OTA updates); and existing Node.js server libraries keep running on
          denext&apos;s Node.js 26.15.1 runtime.
        </li>
        <li>
          <strong>From Tauri:</strong> your web frontend stays intact; <code>tauri.conf.json</code>
          {" "}
          window metadata and capability allowlists map to <code>denext.config.ts</code>{" "}
          (<code>desktop.capabilities</code>); and pure-JS/TS backend handlers replace Rust glue
          code while keeping native OS WebView delivery.
        </li>
      </ul>

      <h2>Reproducing these benchmarks yourself</h2>
      <p>
        The benchmark harness and fast performance-budget regression gate live in{" "}
        <code>benchmarks/</code> and <code>scripts/bench/</code>:
      </p>
      <Code lang="sh">
        {`# Run the full benchmark suite and update benchmarks/results.json
deno run -A scripts/toolchain-deno.ts run -A scripts/bench/run.ts

# Fast local smoke run (fewer iterations, skip external tool probes)
deno run -A scripts/toolchain-deno.ts run -A scripts/bench/run.ts --quick --no-adapters

# Run the performance-budget regression gate (exits non-zero on regression)
deno run -A scripts/toolchain-deno.ts run -A scripts/bench/check-perf.ts`}
      </Code>

      <h2>When Tauri or Electron is still the better fit</h2>
      <ul>
        <li>
          <strong>Hard &lt;10 MB installer ceiling:</strong>{" "}
          Because denext bundles its self-contained Deno runtime (including V8 and Node.js 26
          compatibility), a minimal WebView app starts around ~18–30 MB. If you need a 4 MB tray
          utility with no JS backend, Tauri&apos;s Rust binary is smaller.
        </li>
        <li>
          <strong>Deep Rust systems code as the primary backend:</strong>{" "}
          If 80% of your app is already custom Rust crates talking directly to OS APIs, Tauri keeps
          that code first-class without an FFI boundary.
        </li>
        <li>
          <strong>Chromium-extension or legacy Electron-only APIs:</strong>{" "}
          If you load Chrome extensions, rely on Electron&apos;s <code>webContents</code>{" "}
          debugging hooks, or ship proprietary native Electron addons tied to Electron&apos;s ABI,
          stay on Electron.
        </li>
      </ul>
    </DocsShell>
  );
}
