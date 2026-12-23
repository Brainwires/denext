import { Callout, Code, DocsShell } from "../../../components/ui.tsx";
import { DOCS_VERSION } from "../../layout.tsx";

/** The release these docs describe, without a prerelease tag (`3.2.0` from `3.2.0-rc.1`). */
const RELEASE = DOCS_VERSION.replace(/-.*$/, "");

export const metadata = {
  title: "Getting started",
  description:
    "A denext project is a Deno project — no package.json, no node_modules, just a deno.json and an app/ directory.",
};

export default function GettingStarted() {
  return (
    <DocsShell
      active="getting-started"
      title="Getting started"
      lead="A denext project is a Deno project. No package.json, no node_modules — a deno.json and an app/ directory."
    >
      <Callout>
        <strong>Install one thing.</strong> The <code>denext</code>{" "}
        command is the only install. denext&apos;s Deno build (with native TypeScript 7 checking),
        esbuild, the formatter, linter and test runner, Lightning CSS and swc, and the database
        clients come with it or arrive the first time a command needs them, pinned to your denext
        release; Gleam and a managed fastlane follow the same way when you use them. No bundler,
        test-runner or compiler config to write. See{" "}
        <a href="/docs/toolchain">denext&apos;s Deno toolchain</a>.
      </Callout>
      <h2>Install the CLI</h2>
      <p>
        The <code>denext</code>{" "}
        command is all you need — no Deno install: it brings its own Deno (denext's toolchain), and
        every example below is one word instead of a URL:
      </p>
      <Code lang="sh">
        {`curl -fsSL https://denext.dev/install.sh | sh   # ~/.denext/bin/denext (macOS, Linux)
irm https://denext.dev/install.ps1 | iex         # Windows PowerShell: %USERPROFILE%\\.denext\\bin
# or through a package manager:
brew install brainwires/tap/denext               # Homebrew (macOS, Linux)
scoop bucket add denext https://github.com/Brainwires/scoop-denext
scoop install denext/denext                      # Scoop (Windows)
winget install Brainwires.denext                 # winget (Windows)
nix profile install github:Brainwires/nix-denext # Nix (macOS, Linux, NixOS)
# or, with Deno already installed (a launcher in ~/.deno/bin, which must be on PATH):
deno install -A -g -n denext jsr:@denext/denext/cli
denext runtime install   # then: the toolchain, and every verb cached for offline use`}
      </Code>
      <p>
        Each line installs its own{" "}
        <code>denext</code>, and each upgrades the same way it installed: run{" "}
        <code>install.sh</code> / <code>install.ps1</code> again, <code>brew upgrade denext</code>,
        {" "}
        <code>scoop update denext</code>, <code>winget upgrade Brainwires.denext</code>, or{" "}
        <code>deno install</code> again with <code>-f</code>. They don&apos;t replace one another:
        {" "}
        <code>deno install</code> writes <code>~/.deno/bin/denext</code> and leaves an{" "}
        <code>install.sh</code> binary in <code>~/.denext/bin</code>{" "}
        as it is, so the shell runs whichever comes first on PATH. <code>denext version</code>{" "}
        says which one runs (<code>(binary)</code> for the installers and package managers).{" "}
        <code>denext upgrade</code> moves a project&apos;s pins, never the command itself.
      </p>
      <p>
        A script run through a pipe can&apos;t change the PATH of the shell that started it, so{" "}
        <code>install.sh</code>{" "}
        adds one marked block (<code># &gt;&gt;&gt; denext &gt;&gt;&gt;</code>) to your login
        shell&apos;s startup file instead — <code>~/.zshrc</code>, <code>~/.bashrc</code>{" "}
        (plus the login file bash reads on macOS), fish&apos;s{" "}
        <code>conf.d/denext.fish</code>, nushell&apos;s <code>env.nu</code>, or{" "}
        <code>~/.profile</code>{" "}
        — and prints the one line that puts denext on PATH in the current shell. On a terminal it
        asks first, and offers your other installed shells too; a re-run updates the block, never
        adds a second. Flags go after <code>sh -s --</code>: <code>--modify-path</code>{" "}
        (the login shell, the default without a terminal), <code>--modify-path=all</code>,{" "}
        <code>--no-modify-path</code> (or <code>DENEXT_MODIFY_PATH=1 | all | 0</code>), and{" "}
        <code>--uninstall</code>, which removes the binary and every block it wrote:
      </p>
      <Code lang="sh">
        {`curl -fsSL https://denext.dev/install.sh | sh -s -- --no-modify-path
curl -fsSL https://denext.dev/install.sh | sh -s -- --uninstall`}
      </Code>
      <p>
        To move only the runtime of a denext you already have, without reinstalling the binary, pass
        {" "}
        <code>--runtime-only</code> (it runs <code>denext runtime upgrade</code>);{" "}
        <code>--runtime=&lt;version&gt;</code>{" "}
        installs that runtime release and makes it your default (on its own it also installs the
        latest denext; add <code>--runtime-only</code> to keep yours). On Windows the same flags are
        {" "}
        <code>-RuntimeOnly</code> and <code>-Runtime &lt;version&gt;</code> (and{" "}
        <code>DENEXT_RUNTIME_ONLY=1</code> / <code>DENEXT_RUNTIME_VERSION</code>{" "}
        everywhere). With either flag, a runtime that can&apos;t be installed fails the run:
      </p>
      <Code lang="sh">
        {`curl -fsSL https://denext.dev/install.sh | sh -s -- --runtime-only
curl -fsSL https://denext.dev/install.sh | sh -s -- --runtime=<version>
& ([scriptblock]::Create((irm https://denext.dev/install.ps1))) -RuntimeOnly`}
      </Code>
      <p>
        After installing the binary, the installer runs <code>denext runtime upgrade</code>{" "}
        — the newest denext runtime (denext's own Deno build) this denext supports, verified by the
        binary against the signed <a href="/docs/runtime-channel">runtime channel</a>{" "}
        and made your machine's default — and, only when no <code>deno</code> is on your PATH,{" "}
        <code>denext runtime link</code>, so <code>deno</code> runs that runtime too (a link at{" "}
        <code>~/.denext/bin/deno</code>; on Windows <code>deno.cmd</code>). A <code>deno</code>{" "}
        you have is never replaced, and never used by denext either.{" "}
        <code>DENEXT_NO_DENO_LINK=1</code> skips the link and <code>DENEXT_NO_RUNTIME=1</code>{" "}
        both steps; when the channel can&apos;t be read, the installer installs the runtime this
        denext bundles instead (<code>denext runtime install</code>) and links that. A failed
        download (offline) is one warning, and the binary fetches the toolchain on the first command
        that needs it instead — a command that can&apos;t get it stops with the fix rather than run
        another Deno. Every verb that runs Deno —{" "}
        <code>
          denext task …
        </code>, <code>denext test</code>, <code>denext fmt</code>,{" "}
        <code>denext lint</code>, the project-pinned re-exec below — runs on that toolchain, and
        {" "}
        <code>denext task</code> puts it first on the task's PATH as{" "}
        <code>deno</code>, so a task that calls <code>deno …</code>{" "}
        works on a machine with no Deno installed.
      </p>
      <p>
        The CLI loads only the verb you run, so <code>denext --help</code> and{" "}
        <code>--version</code>{" "}
        answer at once. The compiled binary embeds every verb; a CLI installed from JSR with{" "}
        <code>deno install</code>{" "}
        caches each verb's modules on its first online run (in the background) or in{" "}
        <code>denext runtime install</code>, so run that once before working offline.
      </p>
      <p>
        The binary is a CLI, not a second copy of the framework: inside a project it runs the denext
        that project pins in <code>deno.json</code> (a <code>deno run</code>{" "}
        child on that toolchain), so it never silently swaps your app's framework version. Pin a
        version — <code>jsr:@denext/denext@^{RELEASE}</code>, as <code>denext create</code>{" "}
        writes — and that is what the binary defers to; an unversioned{" "}
        <code>jsr:@denext/denext</code>{" "}
        means "the latest published version", which is reproducible only until the next release.
        With Deno installed, read-only or general CLI commands can also be invoked directly via{" "}
        <code>deno run -A jsr:@denext/denext/cli</code> (add <code>--no-config</code>{" "}
        on a repository you don't trust). In denext 5.0, running least-privilege <code>start</code>
        {" "}
        or <code>test</code> requires denext's own toolchain — use <code>denext task start</code>,
        {" "}
        <code>denext test</code>, or <code>denext runtime link</code>.
      </p>
      <p>
        The installer downloads the release archive for your platform (<code>
          denext-&lt;target&gt;.tar.gz
        </code>), verifies it against the release's <code>SHA256SUMS</code> (or the per-archive{" "}
        <code>&lt;archive&gt;.sha256</code>) and refuses to install without a checksum —{" "}
        <code>DENEXT_INSECURE=1</code>{" "}
        is the one loud override. A checksum from the same release proves integrity, not origin, so
        every archive also carries a build-provenance attestation signed for the release workflow:
        with the GitHub CLI (<code>gh</code>) installed and signed in, the archive must pass{" "}
        <code>gh attestation verify</code>{" "}
        or nothing is installed (<code>DENEXT_REQUIRE_ATTESTATION=1</code>{" "}
        refuses an install that can't check it). On Windows, a signed <code>denext.exe</code>{" "}
        must also carry a valid Authenticode signature of its own: a file Windows vouches for only
        through a system catalog (one of its own binaries) is refused. It resolves the{" "}
        <em>latest stable</em>{" "}
        release: release candidates are GitHub prereleases and are never "latest", so pick one with
        {" "}
        <code>DENEXT_VERSION=v&lt;version&gt;-rc.N</code>{" "}
        if you want it. The latest-version lookup uses GitHub's API, which allows 60 anonymous
        requests an hour per IP: with <code>GITHUB_TOKEN</code> (or{" "}
        <code>GH_TOKEN</code>) set, both installers send it on that one <code>api.github.com</code>
        {" "}
        call (never on a download, and never print it), and when the API refuses they read the
        version from the <code>github.com/…/releases/latest</code>{" "}
        redirect instead, so a shared CI runner or office network still installs. Gatekeeper is not
        part of this path by design: a file fetched by <code>curl | sh</code>{" "}
        never carries the quarantine attribute (the script strips it anyway, for a binary that
        arrived by browser), so the macOS CLI binary is not stapled — a bare executable cannot be —
        and runs whether or not the release was signed. It <em>is</em>{" "}
        code-signed and notarized when the release was built with the Apple Developer ID secrets,
        and ships unsigned otherwise. On Windows, <code>install.ps1</code>{" "}
        does the same per-user with no administrator rights: it downloads{" "}
        <code>denext-x86_64-pc-windows-msvc.zip</code> (on Windows on Arm the native{" "}
        <code>denext-aarch64-pc-windows-msvc.zip</code>, or the x64 build, which runs under
        emulation, for a release that predates it), verifies it the same way, installs{" "}
        <code>denext.exe</code> to <code>%USERPROFILE%\.denext\bin</code> and adds that to your user
        {" "}
        <code>Path</code> and to the current session&apos;s, so <code>denext</code>{" "}
        works in that window at once (<code>-NoModifyPath</code> or{" "}
        <code>DENEXT_MODIFY_PATH=0</code> leaves both alone). Uninstall with{" "}
        <code>&amp; ([scriptblock]::Create((irm https://denext.dev/install.ps1))) -Uninstall</code>.
        The Homebrew formula, the Scoop manifest, the winget manifests and the Nix flake are
        generated from each stable release&apos;s checksums and published to the{" "}
        <code>Brainwires/homebrew-tap</code> tap, the <code>Brainwires/scoop-denext</code> bucket,
        {" "}
        <code>microsoft/winget-pkgs</code>{" "}
        (where a new version appears once its pull request is merged) and the{" "}
        <code>Brainwires/nix-denext</code>{" "}
        flake; a release candidate is never published there. The Nix package also carries
        denext&apos;s Deno toolchain, patched for the Nix store, and hands it to <code>denext</code>
        {" "}
        through <code>DENEXT_PACKAGED_TOOLCHAIN</code>, so nothing is downloaded on first use (see
        {" "}
        <a href="/docs/toolchain#packaged-toolchain">the toolchain</a>). Each release attaches them
        too. The binary runs on denext&apos;s Deno toolchain, which is built for every platform the
        binary is, Windows on Arm included.
      </p>

      <h2>Create a project</h2>
      <p>Scaffold a new app with the CLI:</p>
      <Code lang="sh">
        {`denext create my-app
cd my-app
denext task dev`}
      </Code>
      <p>
        That writes a{" "}
        <code>deno.json</code>, a root layout, a home page that is a Server Component, one{" "}
        <code>"use client"</code> counter island (<code>app/counter.tsx</code>) it renders, and the
        {" "}
        <code>.vscode</code> files that turn on the Deno language server (see{" "}
        <a href="#editor-setup">Editor setup</a>; <code>--no-vscode</code> skips them).{" "}
        <code>--template minimal</code> is a bare page; <code>--template lustre</code> is a{" "}
        <a href="/docs/gleam#lustre">Lustre</a>{" "}
        counter in Gleam, used as an island, a custom element and a server component. Or start by
        hand — the minimum is a <code>deno.json</code>, a root layout, and a page.
      </p>

      <h2>deno.json</h2>
      <Code lang="jsonc">
        {`{
  "tasks": {
    "dev": "deno run -A jsr:@denext/denext@^${RELEASE}/cli dev .",
    "build": "deno run -A jsr:@denext/denext@^${RELEASE}/cli build .",
    "start": "deno run --allow-net --allow-read --allow-env --allow-write=.denext jsr:@denext/denext@^${RELEASE}/cli start .",
    "test": "deno run -A jsr:@denext/denext@^${RELEASE}/cli test"
  },
  "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "denext" },
  "imports": { "denext": "jsr:@denext/denext@^${RELEASE}" }
}`}
      </Code>
      <p>
        The version in <code>imports</code> is the project's pin — what the <code>denext</code>{" "}
        binary defers to — and the tasks name the same version, so <code>denext task build</code>
        {" "}
        and <code>denext build</code> run the same framework. <code>denext create</code>{" "}
        writes both. <code>start</code>{" "}
        only serves, so it runs with least-privilege guardrails: network, read, env, and a write
        grant for <code>.denext</code>{" "}
        alone, where the default cache lives. They are checks inside Deno, not a sandbox: see{" "}
        <a href="/docs/permissions">Permissions</a>.
      </p>
      <p>
        <code>denext upgrade</code> moves them together, with every first-party{" "}
        <code>@denext/*</code>{" "}
        package you pin: to the newest denext that each of those packages has a compatible version
        for (a package's compatibility is its own <code>@denext/denext</code>{" "}
        range), keeping each pin's <code>^</code>/<code>~</code> and the rest of the file as it was.
        {" "}
        <code>--dry-run</code> prints the plan, <code>--check</code>{" "}
        exits 1 when anything is out of date (for CI), and <code>--to 5.0.0</code>{" "}
        names the version (one older than the pin also needs <code>--allow-downgrade</code>).
      </p>

      <h2>Your first page</h2>
      <Code lang="tsx">
        {`// app/layout.tsx
export default function RootLayout({ children }) {
  return <div class="app">{children}</div>;
}

// app/page.tsx
export default function Home() {
  return <h1>Hello from denext</h1>;
}`}
      </Code>

      <Callout kind="note">
        Server Components are the default. Add <code>"use client"</code>{" "}
        at the top of a file only for interactivity — everything else stays on the server and ships
        no JavaScript.
      </Callout>

      <h2 id="server-and-client">Server and client code — what ships to the browser</h2>
      <p>
        There is one model, and it is the App Router's. A file under <code>app/</code> is a{" "}
        <strong>Server Component</strong>{" "}
        unless it says otherwise: it runs only on the server, it can be <code>async</code>{" "}
        and await a database or a <code>fetch</code>{" "}
        directly, and none of its code reaches the browser. Interactivity — state, effects, event
        handlers, any hook — lives in a file that opens with <code>"use client"</code>: a{" "}
        <strong>client island</strong>{" "}
        that is server-rendered like everything else, then bundled and hydrated in the browser. This
        is exactly what <code>denext create</code> scaffolds and{" "}
        <code>
          denext generate component
        </code>{" "}
        writes:
      </p>
      <Code lang="tsx">
        {`// app/page.tsx — a Server Component: no "use client", no hooks, ships no JS
import { listNotes } from "../lib/db.ts"; // node:sqlite — stays on the server
import { Counter } from "./counter.tsx";

export default async function Home() {
  const notes = await listNotes();
  return (
    <>
      <ul>{notes.map((n) => <li key={n.id}>{n.title}</li>)}</ul>
      <Counter initial={notes.length} />
    </>
  );
}

// app/counter.tsx — the island: the one file the browser runs
"use client";
import { useState } from "denext";

export function Counter({ initial }: { initial: number }) {
  const [n, setN] = useState(initial);
  return <button type="button" onClick={() => setN(n + 1)}>{n}</button>;
}`}
      </Code>
      <h3>What crosses the boundary</h3>
      <p>
        The page renders the island with props, and those props travel as data — so they must be
        {" "}
        <strong>serialisable</strong>: strings, numbers, booleans, plain objects and arrays, Dates,
        Maps, Sets, URLs, promises (read them with <code>use()</code>), and <code>children</code>
        {" "}
        (which may itself contain Server Components). Two kinds of function cross as a{" "}
        <em>reference</em>: a <strong>Server Action</strong> (an export of a{" "}
        <code>"use server"</code> module, passed as <code>action</code>{" "}
        to a form or as any prop) and a Live channel. A plain function does not — an{" "}
        <code>{"onClick={() => …}"}</code>{" "}
        passed from a Server Component to a client component is dropped, and in dev the renderer
        warns naming the component and the prop. Move the handler into the island, or hand the
        island a Server Action.
      </p>
      <h3>Modules that must never ship</h3>
      <p>
        A <code>lib/db.ts</code> that opens <code>node:sqlite</code> or reads{" "}
        <code>Deno.env.get(…)</code> is{" "}
        <strong>server-only</strong>. Imported from a Server Component it is fine; imported from
        {" "}
        <code>"use client"</code>{" "}
        code it would be bundled for the browser. denext fails that build —{" "}
        <code>denext build</code> / <code>export</code>{" "}
        name the module, why it is server-only and the entry that pulled it in, and{" "}
        <code>denext dev</code>{" "}
        refuses the route's entry with the same message instead of letting the page fail in the
        browser. Mark the module so the intent is explicit and the failure is about the marker
        rather than an incidental <code>node:</code> import:
      </p>
      <Code lang="ts">
        {`// lib/db.ts
import { serverOnly } from "denext";
serverOnly(); // or \`import "server-only"\` in a migrated / --compatibility app

import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(Deno.env.get("DB_PATH") ?? "app.db");
export const listNotes = () => db.prepare("SELECT * FROM notes").all();`}
      </Code>
      <p>
        Type-only imports (<code>import type {"{ Note }"} from "../lib/db.ts"</code>) are erased and
        never count — an island can share the page's types freely.
      </p>
      <h3>The compatibility path: a whole route as client code</h3>
      <p>
        denext also runs a route that has <em>no</em> <code>"use client"</code>{" "}
        boundary but does use hooks or event handlers directly in <code>page.tsx</code>{" "}
        or a layout — the whole route (page, layouts, everything they import) is then bundled and
        hydrated as one unit. That is a <strong>compatibility mode</strong>{" "}
        for apps written that way (many migrated ones are); it works, it navigates correctly, and
        {" "}
        <a href="/docs/architecture#soft-navigation-two-mechanisms-one-correct-behavior">
          Architecture
        </a>{" "}
        explains what it costs. Do not write new code this way: the moment such a route imports a
        server-only module, the build fails as above, and the fix is the model on this page — keep
        the page a Server Component and move the interactive part into an island. See{" "}
        <a href="/docs/client-components">Client Components</a>,{" "}
        <a href="/docs/server-actions">Server Actions</a> and{" "}
        <a href="/docs/islands">Islands &amp; hydration</a> for the rest.
      </p>

      <h2 id="editor-setup">Editor setup</h2>
      <p>
        A denext project resolves <code>denext</code> through <code>deno.json</code>'s{" "}
        <code>imports</code>, which the built-in TypeScript server in VS Code does not read — it
        would flag every <code>denext</code> import as unresolved while <code>deno check</code>{" "}
        passes. <code>denext create</code> (and <code>denext migrate</code>) write{" "}
        <code>.vscode/settings.json</code> with <code>"deno.enable": true</code> and{" "}
        <code>.vscode/extensions.json</code> recommending{" "}
        <code>denoland.vscode-deno</code>; install the extension when prompted and the editor uses
        the same resolution, types and lint plugin as the CLI. Any editor that speaks the Deno
        language server works the same way. The settings also hold{" "}
        <code>"deno.unstable": ["tsgo-lsp"]</code>, which runs the language server on its TypeScript
        7 backend (the native build denext's Deno toolchain ships). On the current toolchain that
        backend is also the runtime&apos;s own default, with no setting or an empty list; a{" "}
        <code>deno.unstable</code> list naming other features but not <code>"tsgo-lsp"</code>, or
        {" "}
        <code>DENO_UNSTABLE_TSGO_LSP=0</code>, keeps TypeScript 6, and{" "}
        <code>DENEXT_TSGO_LSP=0</code> only stops denext writing the entry (see{" "}
        <a href="/docs/toolchain#typescript-7-language-server">TypeScript 7 language server</a>).
        Type-check from the terminal with <code>denext check</code>, and lint with{" "}
        <code>denext lint</code> — the <code>denext/*</code>{" "}
        rules (rules-of-hooks, directive placement) run there too. Both forward to Deno and print
        each diagnostic they recognize as a plain-language explanation with a fix, the original kept
        under it (<code>--raw</code>, or{" "}
        <code>DENEXT_RAW_DIAGNOSTICS=1</code>, prints Deno's output unchanged; see{" "}
        <a href="/docs/error-handling#explained-type-errors">Explained type errors</a>).
      </p>

      <h2 id="fallow">Code health gate (fallow)</h2>
      <p>
        <code>denext create my-app --fallow</code> (or the picker's fallow entry) adds{" "}
        <a href="https://docs.fallow.tools">fallow</a>, the dead-code, duplication and complexity
        gate denext itself is built under. It writes a <code>fallow.toml</code>{" "}
        that declares denext's path-loaded files (routes, <code>denext.config.ts</code>,{" "}
        <code>middleware.ts</code>, <code>jobs/*.ts</code>, …) as entry points, a{" "}
        <code>.githooks/pre-commit</code> gate, the coverage converter, and an{" "}
        <code>AGENTS.md</code>{" "}
        telling coding agents to run the gate before committing. fallow runs from npm through Deno
        at a pinned version, so nothing is installed globally:
      </p>
      <Code lang="sh">
        {`denext task fallow:audit      # the changed-code gate: exit 1 on a "fail" verdict
denext task hooks:install     # git runs that gate before every commit (git config core.hooksPath)
denext task fallow            # dead code + duplication + health over the whole project
denext task coverage:fallow   # deno test --coverage → coverage/coverage-final.json (measured CRAP)`}
      </Code>
      <p>
        The hook is installed only when you run <code>hooks:install</code>{" "}
        — the scaffold never touches{" "}
        <code>.git</code>. To add the same setup to an existing project, run{" "}
        <code>denext fallow init</code> (it writes only the missing files and splices the tasks into
        {" "}
        <code>deno.json</code>
        ). In CI, run the gate against the pull request's base branch:
      </p>
      <Code lang="yaml">
        {`- uses: actions/checkout@v4
  with: { fetch-depth: 0 } # the audit diffs against the base branch
- uses: denoland/setup-deno@v2
- run: deno task fallow:audit --base origin/\${{ github.base_ref }}`}
      </Code>
      <p>
        Prefer a global binary (it also lets fallow's own <code>fallow agent install</code>{" "}
        wire editor and agent hooks)? <code>npm install -g fallow</code> or{" "}
        <code>cargo install fallow-cli</code> works with the same <code>fallow.toml</code>.
      </p>

      <h2 id="mcp">Coding agents (MCP)</h2>
      <p>
        <code>denext create my-app --mcp</code>{" "}
        (pre-checked in the interactive picker) registers denext's{" "}
        <a href="/docs/mcp">MCP server</a> for the project: a <code>deno task mcp</code>{" "}
        that runs the denext version <code>deno.json</code> pins, wired into <code>.mcp.json</code>
        {" "}
        (Claude Code), <code>.vscode/mcp.json</code> and{" "}
        <code>.cursor/mcp.json</code>. Agents opened in the project can then lint snippets for
        Next-isms, search the docs offline, scaffold and render routes. For an existing project, run
        {" "}
        <code>denext mcp init</code> (<code>--clients all</code>{" "}
        adds Gemini CLI and Codex); it merges into config files that already list other servers.
      </p>

      <h2 id="monorepo">Monorepos</h2>
      <p>
        <code>denext create my-shop --monorepo</code>{" "}
        scaffolds a Deno workspace instead of a single app: the app in <code>apps/web</code>{" "}
        (every other create option applies to it) and the packages it shares in{" "}
        <code>packages/ui</code> and{" "}
        <code>packages/shared</code>, which Server Components and client islands alike import by
        name, such as <code>@my-shop/ui</code>. The root's tasks delegate to the app, and{" "}
        <code>denext task check</code> formats, lints and tests every member. See{" "}
        <a href="/docs/monorepo">Monorepos</a>.
      </p>

      <h2>Coming from Next.js?</h2>
      <p>
        The file conventions, hooks, and <code>app/</code>{" "}
        router are the same. The differences are small: imports come from <code>denext</code> (not
        {" "}
        <code>react</code>), there's a <code>deno.json</code> instead of{" "}
        <code>package.json</code>, and server helpers live in{" "}
        <code>denext/server</code>. A drop-in migration tool (<code>
          denext migrate
        </code>) aliases <code>next/*</code> and <code>react</code>{" "}
        so most existing App Router apps run unchanged.
      </p>
    </DocsShell>
  );
}
