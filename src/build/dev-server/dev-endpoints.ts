// Dev-only endpoints and their guards: the cross-origin gate every dev endpoint shares,
// the dev black-box log/state endpoints, the async debounced type-check, and the
// open-in-editor endpoint (in-project files only).

import { basename, fromFileUrl, resolve, SEPARATOR } from "@std/path";
import { browserLogEvent, type DevEventKind } from "../dev-events.ts";
import { checkTypes } from "../../ts/check.ts";
import { isCompat } from "./compat.ts";
import { customSchemeOrigin, liveCorsAllowed } from "../../server/origin-check.ts";
import type { CorsPolicy } from "../../server/cors.ts";
import { enrichFrame, explainForOverlay, explainForTerminal, pushError } from "./reload.ts";
import type { DevState } from "./state.ts";
import { isDevTokenHeaderClient } from "./dev-token.ts";

/**
 * Is `request` allowed to reach a dev-only endpoint? Defeats a cross-origin page a
 * developer visits from reaching the dev reload/HMR channel — or the editor-launch
 * endpoint — while `deno task dev` runs (cf. CVE-2025-48068).
 *
 * A cross-site request is rejected via `Sec-Fetch-Site` FIRST: a browser stamps every
 * request with it, and crucially a cross-origin **subresource** load (`<img>`, `<script>`,
 * `<link>`) sends `Sec-Fetch-Site: cross-site` but **no `Origin` header** — so the old
 * "missing Origin ⇒ allow" path was bypassable by such a load. Only after that (header
 * absent — curl/tests, or a browser too old to send it) do we fall back to the `Origin`
 * allowlist, still allowing a missing Origin for non-browser clients.
 *
 * A custom-scheme entry (`myapp://app` — a Deno Desktop window's `desktop.app.origin`, which
 * `denext dev` adds itself) admits an `Origin` byte-exactly equal to it, ahead of the
 * `Sec-Fetch-Site` rule: that window is cross-site to the dev server by construction, and no web
 * page can claim a custom-scheme origin. The host-based rules match `http(s)` origins only.
 */
export function devOriginAllowed(request: Request, url: URL, allowed: string[]): boolean {
  // DNS rebinding: a hostname an attacker controls can resolve to 127.0.0.1, making their
  // page "same-origin" with this dev server in the browser's eyes. The Host the browser
  // sent must therefore be a loopback name or an explicitly allowed dev origin.
  if (!devHostAllowed(url.hostname, allowed)) return false;
  const origin = request.headers.get("origin");
  // Opaque/sandboxed contexts send `Origin: null`; never admit them (GHSA-jcc7-9wpm-mj36).
  if (origin === "null") return false;
  if (origin !== null && allowed.some((a) => customSchemeOrigin(a) === origin)) return true;
  // A present Sec-Fetch-Site is authoritative: same-origin allowed, anything else
  // (cross-site/same-site/none) refused — this is what closes the Origin-less
  // cross-site subresource GET that could otherwise reach a state-changing endpoint.
  const secFetchSite = request.headers.get("sec-fetch-site");
  if (secFetchSite) return secFetchSite === "same-origin";
  // Reached by a LAN / bound address, a bare client (no Sec-Fetch-Site, no Origin) is another
  // machine on the network, not the developer's browser: the Host alone is whatever it sent, so
  // it proves nothing. Every browser that loads the dev app over the LAN stamps Sec-Fetch-Site.
  // The one bare client admitted is a dev client that presented the per-run session token in its
  // header (the desktop dev proxy, which relays a window that sends neither header).
  if (!isLoopbackDevHost(url.hostname)) return isDevTokenHeaderClient(request);
  if (!origin) return true; // curl / tests on this machine — no cross-origin risk
  let host: string;
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false; // another scheme
    host = u.host;
  } catch {
    return false; // malformed Origin
  }
  if (host === url.host) return true; // same-origin
  const hostname = host.split(":")[0];
  return allowed.some((a) => a === origin || a === host || a === hostname);
}

/**
 * The dev Live handshake gate: {@link devOriginAllowed}, or an exactly listed `cors` origin
 * carrying no cookie — and in every case a `Host` that is loopback or an `allowedDevOrigins`
 * entry. That Host check is the DNS-rebinding defense, so a `cors` entry never lifts it.
 *
 * @param request The upgrade request.
 * @param url Its URL.
 * @param allowed The effective `allowedDevOrigins`.
 * @param cors The app's `cors` policy.
 * @returns True when the upgrade may proceed.
 */
export function devLiveOriginAllowed(
  request: Request,
  url: URL,
  allowed: string[],
  cors: CorsPolicy | null,
): boolean {
  if (!devHostAllowed(url.hostname, allowed)) return false;
  return devOriginAllowed(request, url, allowed) || liveCorsAllowed(request, cors);
}

/**
 * Loopback hosts, or a host/hostname listed in `allowedDevOrigins` (a bare host or an `http(s)`
 * origin; a custom-scheme entry names no `Host` the server answers).
 */
function devHostAllowed(hostname: string, allowed: string[]): boolean {
  if (isLoopbackDevHost(hostname)) return true;
  const h = hostname.replace(/^\[|\]$/g, "");
  return allowed.some((a) =>
    a === h || (!isCustomSchemeEntry(a) && a.replace(/^https?:\/\//, "").split(":")[0] === h)
  );
}

/** A loopback `Host` name (`localhost`, `*.localhost`, `127.0.0.1`, `::1`). */
function isLoopbackDevHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "");
  return h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1" || h === "::1";
}

/** An `allowedDevOrigins` entry with a scheme other than `http(s)` (`myapp://app`). */
function isCustomSchemeEntry(entry: string): boolean {
  return entry.includes("://") && !/^https?:\/\//i.test(entry);
}

/**
 * The editor launch command + args for `file:line:column`, or `null` when no editor
 * can be resolved. Honors `DENEXT_EDITOR` / `VISUAL` / `EDITOR` (default: VS Code's
 * `code`), and shapes the args per editor family so the cursor lands on the line.
 * Pure (no spawn) so it's unit-testable.
 */
export function editorCommand(
  file: string,
  line: number,
  column: number,
  env: (k: string) => string | undefined = Deno.env.get,
): { cmd: string; args: string[] } | null {
  const cmd = env("DENEXT_EDITOR") || env("VISUAL") || env("EDITOR") || "code";
  const base = basename(cmd).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
  if (/^(code|code-insiders|codium|vscodium|cursor|windsurf|positron)$/.test(base)) {
    return { cmd, args: ["--goto", `${file}:${line}:${column}`] };
  }
  if (/^(subl|sublime_text|sublime|atom)$/.test(base)) {
    return { cmd, args: [`${file}:${line}:${column}`] };
  }
  if (/^(webstorm|idea|pycharm|goland|rider|phpstorm|clion|rubymine|fleet)$/.test(base)) {
    return { cmd, args: ["--line", String(line), "--column", String(column), file] };
  }
  if (/^(vim|nvim|nano|hx|helix|kak|micro|emacs|emacsclient)$/.test(base)) {
    return { cmd, args: [`+${line}`, file] }; // terminal editors — best-effort
  }
  return { cmd, args: [file] };
}

/**
 * Whether `p` is `dir` itself or a path under it (both already normalized/absolute, so both
 * use the platform separator — `\` on Windows).
 */
export function withinDir(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir.endsWith(SEPARATOR) ? dir : dir + SEPARATOR);
}

/** Launch the editor for `file:line:column`; returns whether the spawn started. */
function spawnEditor(file: string, line: number, column: number): boolean {
  const resolved = editorCommand(file, line, column);
  if (!resolved) return false;
  try {
    new Deno.Command(resolved.cmd, { args: resolved.args, stdout: "null", stderr: "null" }).spawn();
    return true;
  } catch {
    return false;
  }
}

/** What the dev black-box endpoints read: the event log and the project (both dev servers). */
export type DevLogHost = Pick<DevState, "devEvents" | "paths">;

/** How many lines one dev-log POST may carry (the page batches its console). */
const MAX_LOG_BATCH = 50;

/**
 * POST /_denext/dev-log — record browser-reported console/error lines in the black box. The
 * body is one line or an array of lines (the dev page's console capture batches them).
 */
export async function devLogResponse(st: DevLogHost, request: Request): Promise<Response> {
  try {
    const body = await request.json();
    const lines = Array.isArray(body) ? body.slice(0, MAX_LOG_BATCH) : [body];
    for (const line of lines) {
      const event = browserLogEvent(line);
      if (event) st.devEvents.record(event);
    }
  } catch { /* malformed body — ignore */ }
  return new Response(null, { status: 204 });
}

const EVENT_KINDS: readonly DevEventKind[] = ["error", "console", "request", "hmr"];

/**
 * GET /_denext/dev-state — the recent dev events (server errors + browser console), plus the
 * server's identity (`pid`, `projectDir`). The identity is what lets an out-of-process reader
 * that found this origin through `.denext/dev.json` prove the server answering is the one that
 * file describes, before it signals the pid the file names (`src/ui/dev-stop.ts`).
 */
export function devStateResponse(st: DevLogHost, url: URL): Response {
  const kindParam = url.searchParams.get("kind") as DevEventKind | null;
  const kind = kindParam && EVENT_KINDS.includes(kindParam) ? kindParam : undefined;
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 50, 1), 500);
  return Response.json({
    events: st.devEvents.snapshot({ kind, limit }),
    total: st.devEvents.size,
    pid: Deno.pid,
    projectDir: st.paths.projectDir,
  });
}

/**
 * Type-check `files` (src/ts/check.ts); the checker's report when it fails, else null (or when
 * the check could not run, or once the dev server stops: its signal ends the check).
 *
 * @param st The dev session (its project paths and stop signal).
 * @param files The files to check.
 * @returns The failure text, or null.
 */
export async function runTypeCheck(
  st: Pick<DevState, "paths" | "options">,
  files: string[],
): Promise<string | null> {
  const result = await checkTypes({
    projectDir: st.paths.projectDir,
    configPath: st.paths.configPath,
    files,
    signal: st.options.signal,
  });
  return result && !result.ok ? result.text || null : null;
}

/**
 * The changed paths the dev loop type-checks: TypeScript sources, never build output under
 * `.denext/` (with either separator — a Windows watcher reports backslash paths).
 *
 * @param changedPaths The paths of one change set.
 * @returns The files to check.
 */
export function typeCheckFiles(changedPaths: readonly string[]): string[] {
  return changedPaths.filter((p) => /\.(ts|tsx)$/.test(p) && !/[\\/]\.denext[\\/]/.test(p));
}

/**
 * Dev-loop type-checking: `deno check` runs async + debounced off the render path on a
 * source edit; a failure surfaces in the overlay (with a codeframe) instead of reaching the
 * browser silently. A monotonic token drops a stale run when a newer edit lands. Skipped
 * for compat/drop-in apps: `deno check` on the raw npm-React source doesn't match the
 * next-compat build's rewritten module graph, so it would false-positive.
 */
export function typeCheck(st: DevState, changedPaths: string[]): void {
  if (st.options.signal?.aborted) return;
  if (Deno.env.get("DENEXT_DEV_TYPECHECK") === "0") return;
  const files = typeCheckFiles(changedPaths).filter((p) => {
    try {
      return Deno.statSync(p).isFile;
    } catch {
      return false;
    }
  });
  if (files.length === 0) return;
  const token = ++st.typeCheckToken;
  trackBackground(
    st,
    (async () => {
      if (await isCompat(st)) return;
      if (st.options.signal?.aborted) return;
      const text = await runTypeCheck(st, files);
      if (st.options.signal?.aborted) return;
      if (token !== st.typeCheckToken) return; // superseded by a newer edit
      if (text === null) return; // clean — this edit's refresh/reload already cleared any overlay
      console.error(explainForTerminal(st, text));
      pushError(st, {
        title: "Type error",
        message: text.split("\n").slice(0, 24).join("\n"),
        stack: "",
        ...enrichFrame(st, text),
        ...explainForOverlay(st, text),
      });
    })(),
  );
}

/**
 * Run `work` in the background of the dev session: the server's `finished` waits for it (see
 * {@linkcode DevState.background}).
 *
 * @param st The dev session.
 * @param work The run.
 */
export function trackBackground(st: Pick<DevState, "background">, work: Promise<void>): void {
  st.background.add(work);
  void work.finally(() => st.background.delete(work));
}

/**
 * Settles once the session's background runs have (runs started meanwhile included).
 *
 * @param st The dev session.
 */
export async function backgroundSettled(st: Pick<DevState, "background">): Promise<void> {
  while (st.background.size > 0) await Promise.allSettled([...st.background]);
}

/**
 * Resolve a request's `file` param to an absolute path that is a real file **inside the
 * project**, or `null` when it isn't — never open an arbitrary path on the host. Symlinks
 * are resolved and containment RE-verified against the real project root: an in-project
 * symlink pointing outside (project/x -> /etc/passwd) passes the lexical prefix check but
 * must not be opened.
 */
function resolveInProjectFile(st: DevState, file: string): string | null {
  let abs: string;
  try {
    abs = file.startsWith("file://") ? fromFileUrl(file) : resolve(file);
  } catch {
    return null;
  }
  if (!withinDir(abs, st.paths.projectDir)) return null;
  let real: string, realRoot: string;
  try {
    real = Deno.realPathSync(abs);
    realRoot = Deno.realPathSync(st.paths.projectDir);
  } catch {
    return null; // not found / unreadable
  }
  if (!withinDir(real, realRoot)) return null;
  try {
    return Deno.statSync(real).isFile ? real : null;
  } catch {
    return null;
  }
}

/** Open a source file in the developer's editor (dev-only, in-project paths only). */
export function openInEditorResponse(st: DevState, params: URLSearchParams): Response {
  const abs = resolveInProjectFile(st, params.get("file") ?? "");
  if (!abs) return new Response("bad or out-of-project file", { status: 400 });
  const line = Number(params.get("line") ?? "1") || 1;
  const column = Number(params.get("column") ?? "1") || 1;
  const launched = spawnEditor(abs, line, column);
  return new Response(launched ? "ok" : "no editor", { status: launched ? 200 : 501 });
}
