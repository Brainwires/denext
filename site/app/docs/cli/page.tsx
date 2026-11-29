import { Code, DocsShell } from "../../../components/ui.tsx";
import cliJson from "./cli.json" with { type: "json" };

export const metadata = {
  title: "CLI reference",
  description:
    "Every built-in denext verb with its flags and positionals — dev, build, start, export, migrate, generate, doctor, analyze, profile, desktop, plugin, patch, job, mcp and the rest, plus the Deno commands it forwards — generated from the command registry.",
};

interface Flag {
  name: string;
  alias?: string;
  altNames?: string[];
  type: string;
  valueName?: string;
  optionalValue?: boolean;
  default?: string | number | boolean;
  description: string;
}

interface Positional {
  name: string;
  required: boolean;
  variadic: boolean;
  description: string;
}

interface Command {
  name: string;
  aliases?: string[];
  summary: string;
  usage: string;
  description?: string;
  flags: Flag[];
  positionals: Positional[];
}

const cli = cliJson as unknown as {
  globalFlags: Flag[];
  commands: Command[];
  denoVerbs: { name: string; summary: string }[];
};

/** `--port, -p <port>` (or `--inspect-renderer[=<addr>]`) — the label column of a flags table. */
function flagLabel(f: Flag): string {
  const alt = (f.altNames ?? []).map((n) => `, --${n}`).join("");
  const alias = f.alias ? `, -${f.alias}` : "";
  if (f.optionalValue) return `--${f.name}${f.valueName ?? ""}${alias}${alt}`;
  return `--${f.name}${alias}${alt}${f.valueName ? " " + f.valueName : ""}`;
}

function FlagTable({ flags }: { flags: Flag[] }) {
  return (
    <table class="table">
      <thead>
        <tr>
          <th>Flag</th>
          <th>Type</th>
          <th>Description</th>
        </tr>
      </thead>
      <tbody>
        {flags.map((f) => (
          <tr key={f.name}>
            <td>
              <code>{flagLabel(f)}</code>
            </td>
            <td>
              {f.type}
              {f.default !== undefined ? ` · default ${JSON.stringify(f.default)}` : ""}
            </td>
            <td>{f.description}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Positionals({ positionals }: { positionals: Positional[] }) {
  return (
    <ul class="mcp-params">
      {positionals.map((p) => (
        <li key={p.name}>
          <code>{p.name}</code> <span class="mcp-type">{p.required ? "required" : "optional"}</span>
          {p.description ? ` — ${p.description}` : ""}
        </li>
      ))}
    </ul>
  );
}

function Verb({ c }: { c: Command }) {
  return (
    <div class="mcp-tool">
      <h2 id={c.name}>
        <code>denext {c.name}</code>
      </h2>
      <p>
        {c.summary}
        {c.aliases?.length ? ` (also: ${c.aliases.map((a) => `denext ${a}`).join(", ")})` : ""}
      </p>
      <Code lang="sh">{c.description ? `${c.usage}\n\n${c.description}` : c.usage}</Code>
      {c.positionals.length ? <Positionals positionals={c.positionals} /> : null}
      {c.flags.length ? <FlagTable flags={c.flags} /> : <p class="mcp-noparams">No flags.</p>}
    </div>
  );
}

export default function Cli() {
  const toc = [
    { id: "deno-verbs", text: "Deno's own commands", level: 2 as const },
    { id: "global-flags", text: "Global flags", level: 2 as const },
    { id: "build-locks", text: "Concurrency and build locks", level: 2 as const },
    ...cli.commands.map((c) => ({ id: c.name, text: `denext ${c.name}`, level: 2 as const })),
  ];
  return (
    <DocsShell
      active="cli"
      title="CLI reference"
      lead="Every built-in denext verb with its flags and positionals — generated from the command registry, so it never drifts from denext --help."
      toc={toc}
    >
      <p>
        The denext CLI is a declarative registry: each verb is a <code>CommandSpec</code>{" "}
        that declares its flags and positionals as data, so{" "}
        <code>--help</code>, "did you mean" suggestions, shell completions (<code>
          denext completions
        </code>) and this page are all derived from one source. The {cli.commands.length}{" "}
        verbs below are the built-ins; run <code>denext &lt;command&gt; --help</code>{" "}
        for the same information in your terminal.
      </p>
      <p>
        Plugin-contributed verbs — <code>openapi</code>, <code>graphql</code>, <code>content</code>,
        {" "}
        <code>htmx</code>, and <code>backend</code> / <code>storage</code> / <code>functions</code>
        {" "}
        — are discovered lazily from a project's config, so they are not listed here; see{" "}
        <a href="/docs/openapi">OpenAPI</a>, <a href="/docs/graphql">GraphQL</a>,{" "}
        <a href="/docs/content-collections">content collections</a>, <a href="/docs/htmx">htmx</a>
        {" "}
        and <a href="/docs/backend">the backend plugin</a>. For how to get a <code>denext</code>
        {" "}
        binary (run it straight from JSR, install it globally, or compile it), see{" "}
        <a href="https://github.com/Brainwires/denext#the-denext-command">the README</a>.
      </p>
      <p>
        Two more tokens are handled by the parser rather than a verb: <code>denext version</code>
        {" "}
        (also <code>--version</code>/<code>-v</code>) prints the version, and{" "}
        <code>denext help [command]</code> (also <code>--help</code>/<code>-h</code>) prints help.
      </p>

      <h2 id="deno-verbs">Deno's own commands</h2>
      <p>
        Every Deno command denext does not define itself runs on{" "}
        <a href="/docs/toolchain">denext's Deno toolchain</a>, exactly as{" "}
        <code>denext deno &lt;command&gt;</code>{" "}
        would: the arguments pass through verbatim, and the exit code and signals come back. A
        script or URL in the verb's place is <code>deno run</code>{" "}
        (<code>denext main.ts</code>). The order is denext's built-ins, then the project's own verbs
        (which print a one-line notice when they shadow a Deno verb), then Deno's. For Deno's
        meaning of a verb denext keeps — <code>test</code>, <code>fmt</code>, <code>upgrade</code>,
        {" "}
        <code>desktop</code>, <code>create</code>, <code>init</code>, … — run{" "}
        <code>denext deno &lt;command&gt;</code>. <code>denext task</code> is Deno's{" "}
        <code>deno task</code>; background and scheduled jobs are{" "}
        <a href="#job">
          <code>denext job</code>
        </a>.
      </p>
      <table class="table">
        <thead>
          <tr>
            <th>Command</th>
            <th>Deno's summary</th>
          </tr>
        </thead>
        <tbody>
          {cli.denoVerbs.map((v) => (
            <tr key={v.name}>
              <td>
                <code>denext {v.name}</code>
              </td>
              <td>{v.summary}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h2 id="global-flags">Global flags</h2>
      <p>
        Accepted on every command, before or after the verb, except{" "}
        <code>--config</code>: only the verbs that run Deno and <code>export</code>{" "}
        read it, and every other verb refuses it.
      </p>
      <FlagTable flags={cli.globalFlags} />

      <h2 id="build-locks">Concurrency and build locks</h2>
      <p>
        Two denext commands writing the same output never interleave: like Cargo, a verb that writes
        build output holds an OS file lock on it for the whole command, and a second invocation
        prints one line and waits for the first to finish:
      </p>
      <Code lang="sh">
        {`$ denext build   # while another \`denext build\` runs here
    Blocking waiting for file lock on build directory .denext (/app/.denext/.denext-lock) — held by another denext process; Ctrl-C to abort`}
      </Code>
      <p>
        The locks are real advisory OS locks (<code>flock</code> on macOS/Linux,{" "}
        <code>LockFileEx</code> on Windows) on files in <code>.denext/</code>
        , released by the OS when the process exits — a crashed or killed build leaves no stale lock
        to clean up, and there is no lock-breaking flag because none is ever needed. As in Cargo,
        the build directory (<code>.denext/</code>
        ) and the output directories are locked separately, so a verb takes only what it writes:
      </p>
      <table class="table">
        <thead>
          <tr>
            <th>Command</th>
            <th>Locks</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <code>build</code>, <code>analyze</code>, <code>content build|list|validate</code>
            </td>
            <td>
              build directory, exclusive (for <code>build</code>, <code>.denext/</code>{" "}
              is also the output, so it is locked once)
            </td>
          </tr>
          <tr>
            <td>
              <code>export</code>, <code>desktop build</code>, <code>desktop run</code>
              {"'"}s export
            </td>
            <td>
              build directory + <code>out/</code>, exclusive (<code>desktop run</code>{" "}
              releases them before the window opens)
            </td>
          </tr>
          <tr>
            <td>
              <code>desktop package</code>, <code>mobile build</code>
            </td>
            <td>
              <code>dist/</code> / <code>dist/mobile/</code> (or <code>--out</code>), exclusive; the
              {" "}
              <code>denext export</code> they run takes the build directory and <code>out/</code>
              {" "}
              itself
            </td>
          </tr>
          <tr>
            <td>
              <code>test --coverage[=dir]</code>
            </td>
            <td>the coverage directory, exclusive</td>
          </tr>
          <tr>
            <td>
              <code>dev</code>
            </td>
            <td>
              build directory, exclusive, per rebuild (startup codegen, typed modules, plugin
              prepare re-runs) — never for the whole session
            </td>
          </tr>
          <tr>
            <td>
              <code>deploy</code>, <code>deploy prepare</code>
            </td>
            <td>build directory, exclusive</td>
          </tr>
          <tr>
            <td>
              <code>doctor</code>
            </td>
            <td>build directory, shared (readers run side by side; a build is waited out)</td>
          </tr>
          <tr>
            <td>
              <code>start</code>, <code>check</code>, <code>lint</code>, <code>fmt</code>
            </td>
            <td>none (builds swap their output in atomically for a running server)</td>
          </tr>
        </tbody>
      </table>
      <p>
        The pinned Deno Desktop runtime cache (<code>
          &lt;DENO_DIR&gt;/denext-desktop-runtime/
        </code>) uses Cargo{"'"}s package-cache modes: reading a cached runtime is shared, a
        download is exclusive among downloaders only, and replacing a bad tree excludes everyone.
        Locks are always taken in one fixed order — package outputs, build directory, output
        directories, then the runtime cache (its mutate lock before its download lock) — so two
        invocations can never each hold what the other waits for. A plugin verb declares its locks
        the same way, with the <code>locks</code> field of its <code>CommandSpec</code>.
      </p>
      <p>
        A wait has no limit unless <code>DENEXT_LOCK_TIMEOUT=&lt;seconds&gt;</code>{" "}
        is set: then the command fails once that long has passed, naming the lock file (useful in
        CI). Within one process, <code>denext dev</code>
        {"'"}s rebuilds take turns on the build directory the same way: one that waits more than a
        few seconds for another prints the same line, naming another task of this process as the
        holder, and the timeout bounds that wait too. A filesystem that cannot lock at all (some
        network mounts) proceeds unlocked with one warning, as Cargo does; so does a shared lock —
        {" "}
        <code>doctor</code> on a read-only checkout — whose lock file cannot be created.
      </p>
      <p>
        A lock file is its user's alone: denext creates it with mode <code>0600</code>{" "}
        and narrows an existing one it owns to{" "}
        <code>0600</code>, since anyone who can open the file can hold it and keep every build
        waiting. On macOS and Linux a lock path that is a symbolic link, or a file another user
        owns, is refused with an error naming the path; remove it (denext recreates it) or{" "}
        <code>chown</code>{" "}
        it back. On Windows the directory{"'"}s ACLs decide who can open the file; denext does not
        change them, so keep a project and <code>DENO_DIR</code> in a directory only you can write.
      </p>

      <div class="mcp-tools">
        {cli.commands.map((c) => <Verb key={c.name} c={c} />)}
      </div>
    </DocsShell>
  );
}
