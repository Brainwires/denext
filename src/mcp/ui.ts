// The `denext ui` tools of `denext mcp`: every UI panel's actions as an MCP tool, run through the
// UI's own server so an agent gets exactly the safety model a browser does.
//
// The bridge starts `denext ui --no-open --port 0 --json` as a CHILD process (the UI never runs
// inside the MCP server, which may have evaluated project code) and talks to its `/api/…` JSON
// twins over 127.0.0.1: it presents the launch token once (the handshake), holds the session
// cookie, and sends every mutation with a same-origin `Origin` and the CSRF token derived from
// that cookie, so the loopback, handshake, origin, CSRF and `--read-only` gates of
// ../ui/security.ts and ../ui/server.ts all apply unchanged.
//
// On top of them, a two-step confirm: a request that changes something (any method but GET) is
// sent only as a preview (`op: "preview"`, which the panels answer with what would change) or
// with `apply: true`. `denext mcp --ui-read-only` starts the UI with `--read-only`, which refuses
// every mutation.

import { resolve } from "@std/path";
import { denoExecutable } from "../build/deno-executable.ts";
import { uiChildInvocation } from "../cli/proc.ts";
import { deriveCsrf, UI_COOKIE, UI_CSRF_HEADER } from "../cli/ui-wire.ts";
import { panelOf, UI_PANELS, type UiPanel } from "../cli/ui-panels.ts";
import type { Tool } from "./tools.ts";

/** How `denext mcp` launches the UI (`--ui-read-only`, `--ui-offline`). */
export interface UiBridgeOptions {
  /** Start the UI with `--read-only`: every mutation is refused. */
  readonly readOnly?: boolean;
  /** Start the UI with `--offline`. */
  readonly offline?: boolean;
}

/** One request to a panel's JSON twin. */
export interface UiCall {
  /** The UI path (without `/api`): a panel's root or a page under it. */
  readonly path: string;
  /** `GET` (default), `POST` or `DELETE`. */
  readonly method: string;
  /** Query parameters. */
  readonly query?: Readonly<Record<string, string>>;
  /** Form fields of a mutation (a string array repeats the field). */
  readonly fields?: Readonly<Record<string, string | readonly string[]>>;
  /** How long a streamed run (a task, a verb) may take before it is stopped. */
  readonly timeoutMs?: number;
}

/** What a UI call answered. */
export interface UiReply {
  /** The HTTP status. */
  readonly status: number;
  /** The JSON body, or the streamed run's lines joined, or the raw text. */
  readonly text: string;
}

/**
 * How long the UI child's stdout is still read for its launch record once the child has exited.
 * Its pipe can outlive it (a process spawned elsewhere at the same moment inherits it on Windows),
 * so the exit, not the pipe's end, is what says it will print nothing more.
 */
const LAUNCH_AFTER_EXIT_MS = 2_000;
/** The longest a streamed run is read before the MCP stops it. */
const DEFAULT_STREAM_MS = 120_000;
/** The most streamed output kept for the reply. */
const MAX_STREAM_CHARS = 200_000;

type UiBridgeState =
  | { readonly kind: "idle" }
  | { readonly kind: "starting"; readonly promise: Promise<void>; readonly epoch: number }
  | {
    readonly kind: "ready";
    readonly child: Deno.ChildProcess;
    readonly drained: Promise<void>;
    readonly cwd: string;
    readonly origin: string;
    readonly cookie: string;
    readonly csrf: string;
    readonly epoch: number;
  };

/** A running `denext ui` child and the session the bridge holds on it. */
export class UiBridge {
  #state: UiBridgeState = { kind: "idle" };
  /** Incremented by `stop()` to cancel any in-flight `#start()` across awaits. */
  #epoch = 0;
  /** Child + cwd owned by an in-flight `#start()` (so `stop()` can tear them down immediately). */
  #pendingChild: Deno.ChildProcess | null = null;
  #pendingDrained: Promise<void> = Promise.resolve();
  #pendingCwd: string | null = null;
  #stopping: Promise<void> | null = null;

  constructor(
    private readonly dir: string,
    private readonly options: UiBridgeOptions = {},
    private readonly argv: () => string[] = () => [denoExecutable(), ...uiChildInvocation()],
  ) {}

  /** The UI's origin once started (`http://127.0.0.1:<port>`). */
  get origin(): string {
    return this.#state.kind === "ready" ? this.#state.origin : "";
  }

  /** Start the child and run the handshake, once. */
  async start(): Promise<void> {
    if (this.#stopping) await this.#stopping;
    if (this.#state.kind === "ready") return;
    if (this.#state.kind === "starting") return await this.#state.promise;
    const epoch = ++this.#epoch;
    const promise = this.#start(epoch).catch(async (error) => {
      if (this.#state.kind === "starting" && this.#state.epoch === epoch) {
        this.#state = { kind: "idle" };
      }
      if (this.#epoch === epoch) await this.#stopResources();
      throw error;
    });
    this.#state = { kind: "starting", promise, epoch };
    return await promise;
  }

  async #start(epoch: number): Promise<void> {
    const [command, ...prefix] = this.argv();
    const flags = ["--no-open", "--port", "0", "--json"];
    if (this.options.readOnly) flags.push("--read-only");
    if (this.options.offline) flags.push("--offline");
    // Outside the project, so nothing Deno looks for in the working directory is the project's.
    const cwd = await Deno.makeTempDir({ prefix: "denext-mcp-ui-" });
    if (this.#epoch !== epoch) {
      await Deno.remove(cwd, { recursive: true }).catch(() => {});
      throw new Error("denext ui bridge stopped");
    }
    this.#pendingCwd = cwd;
    const child = new Deno.Command(command, {
      args: [...prefix, "ui", resolve(this.dir), ...flags],
      cwd,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    this.#pendingChild = child;
    // Drain whatever it prints after the launch record, so a full pipe never stalls it; until
    // then (or when it exits first), `stop()` cancels the pipe.
    const stdout = child.stdout;
    const launch = await firstJsonLine(stdout, child.status);
    if (this.#epoch !== epoch) throw new Error("denext ui bridge stopped");
    const drained = stdout.pipeTo(new WritableStream()).catch(() => {});
    this.#pendingDrained = drained;
    const url = new URL(launch.url);
    if (url.hostname !== "127.0.0.1") throw new Error(`denext ui bound ${url.host}, not loopback`);
    const origin = url.origin;
    // The handshake: the launch token, once, for the session cookie (a separate secret).
    const res = await fetch(url, { redirect: "manual" });
    await res.body?.cancel();
    if (this.#epoch !== epoch) throw new Error("denext ui bridge stopped");
    const secret = cookieValue(res.headers.get("set-cookie"), UI_COOKIE);
    if (res.status !== 302 || secret === null) throw new Error("denext ui refused the handshake");
    const cookie = `${UI_COOKIE}=${secret}`;
    const csrf = await deriveCsrf(secret);
    if (this.#epoch !== epoch) throw new Error("denext ui bridge stopped");
    this.#pendingChild = null;
    this.#pendingDrained = Promise.resolve();
    this.#pendingCwd = null;
    this.#state = { kind: "ready", child, drained, cwd, origin, cookie, csrf, epoch };
    // Observe unexpected child crashes so subsequent requests restart cleanly.
    void child.status.then(async () => {
      if (this.#state.kind === "ready" && this.#state.epoch === epoch) {
        this.#state = { kind: "idle" };
        await drained.catch(() => {});
        await Deno.remove(cwd, { recursive: true }).catch(() => {});
      }
    });
  }

  /**
   * Call a panel's JSON twin.
   *
   * @param call The path, method, query and form fields.
   * @returns The status and the body (a streamed run's lines, joined).
   */
  async request(call: UiCall): Promise<UiReply> {
    await this.start();
    if (this.#state.kind !== "ready") {
      throw new Error("denext ui bridge is not ready");
    }
    const { origin, cookie, csrf } = this.#state;
    const url = new URL(`/api${call.path}`, origin);
    for (const [k, v] of Object.entries(call.query ?? {})) url.searchParams.set(k, v);
    const mutation = call.method !== "GET";
    const res = await fetch(url, {
      method: call.method,
      headers: this.#headers(mutation, origin, cookie, csrf),
      body: mutation ? formBody(call.fields) : undefined,
      redirect: "manual",
    });
    return { status: res.status, text: await replyBody(res, call.timeoutMs) };
  }

  /** The session cookie, and for a change the same-origin `Origin` and the CSRF token. */
  #headers(mutation: boolean, origin: string, cookie: string, csrf: string): Headers {
    const headers = new Headers({ cookie, accept: "application/json" });
    if (mutation) {
      headers.set("origin", origin);
      headers.set(UI_CSRF_HEADER, csrf);
    }
    return headers;
  }

  /**
   * Stop the child (idempotent), resolving once it has exited and its output pipe is closed — so
   * its working directory can be removed next (Windows refuses while a process holds it).
   */
  stop(): Promise<void> {
    this.#epoch++;
    if (this.#stopping) return this.#stopping;
    const run = this.#stopResources().finally(() => {
      if (this.#stopping === run) this.#stopping = null;
    });
    this.#stopping = run;
    return run;
  }

  async #stopResources(): Promise<void> {
    const prev = this.#state;
    this.#state = { kind: "idle" };
    const child = prev.kind === "ready" ? prev.child : this.#pendingChild;
    const drained = prev.kind === "ready" ? prev.drained : this.#pendingDrained;
    const cwd = prev.kind === "ready" ? prev.cwd : this.#pendingCwd;
    this.#pendingChild = null;
    this.#pendingDrained = Promise.resolve();
    this.#pendingCwd = null;
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch { /* already gone */ }
      await child.status.catch(() => {});
      // Unread (it exited before its launch record, or the handshake failed): close it.
      if (!child.stdout.locked) await child.stdout.cancel().catch(() => {});
      await drained.catch(() => {});
    }
    if (cwd !== null) await Deno.remove(cwd, { recursive: true }).catch(() => {});
  }
}

/** A change's form body (a string array repeats the field). */
function formBody(fields: UiCall["fields"]): URLSearchParams {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields ?? {})) {
    for (const item of typeof v === "string" ? [v] : v) body.append(k, item);
  }
  return body;
}

/** A reply's text: a streamed run's lines, a redirect's target, or the body. */
async function replyBody(res: Response, timeoutMs?: number): Promise<string> {
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    return await readStream(res, timeoutMs);
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    return `→ ${res.headers.get("location") ?? "(no location)"}`;
  }
  return await res.text();
}

/**
 * The first line of `stream` parsed as the `denext ui --json` launch record.
 *
 * @param stream The child's stdout.
 * @param exited The child's `status`: once it resolves, the read ends within
 *   {@linkcode LAUNCH_AFTER_EXIT_MS} even while another process still holds the pipe.
 * @returns The launch record; rejects when the child exits (or its stdout ends) without one.
 */
async function firstJsonLine(
  stream: ReadableStream<Uint8Array>,
  exited: Promise<unknown>,
): Promise<{ url: string }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const gone = new Error("denext ui exited before it printed its URL");
  let buf = "";
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = (async () => {
    while (!buf.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw gone;
      buf += decoder.decode(value, { stream: true });
      if (buf.length > 65_536) throw new Error("denext ui printed no launch record");
    }
  })();
  const exit = exited.then(() =>
    new Promise<never>((_, reject) => {
      if (!settled) timer = setTimeout(() => reject(gone), LAUNCH_AFTER_EXIT_MS);
    })
  );
  try {
    await Promise.race([read, exit]);
  } catch (error) {
    // No record is coming: stop reading (a read still pending ends with the cancel).
    read.catch(() => {});
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    settled = true;
    clearTimeout(timer);
  }
  reader.releaseLock();
  for (const line of buf.split("\n")) {
    try {
      const record = JSON.parse(line);
      if (typeof record?.url === "string") return record;
    } catch { /* not the record */ }
  }
  throw new Error("denext ui printed no launch record");
}

/** The value of cookie `name` in a `Set-Cookie` header, or null. */
function cookieValue(header: string | null, name: string): string | null {
  const m = new RegExp(`(?:^|,\\s*)${name}=([^;,\\s]+)`).exec(header ?? "");
  return m ? m[1] : null;
}

/** A streamed run's `data:` lines, read until it closes or `timeoutMs` passes (then stopped). */
async function readStream(res: Response, timeoutMs = DEFAULT_STREAM_MS): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => {});
  }, timeoutMs);
  let raw = "";
  let errored = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
      if (raw.length > MAX_STREAM_CHARS * 2) raw = raw.slice(-MAX_STREAM_CHARS);
    }
  } catch {
    errored = true;
  } finally {
    clearTimeout(timer);
  }
  const lines = raw.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6));
  const closed = lines.at(-1)?.startsWith("— ") === true;
  if (timedOut) lines.push(`— stopped by denext mcp after ${timeoutMs} ms`);
  else if (errored || !closed) lines.push("— stream ended before completion");
  return lines.join("\n");
}

/**
 * The UI pages whose POST really previews when `op` is not `"apply"` (they write only on
 * `op=apply`). Every other change — a page that ignores `op` (`/tasks/run`), acts at once
 * (`/dev`, `/setup`, `/commands`) or writes on a field of its own (`/docker`'s `confirm`) — needs
 * `apply: true`, whatever `op` it carries.
 */
const PREVIEW_PAGES: ReadonlySet<string> = new Set([
  "/generate",
  "/database/rows",
  "/database/policies",
  "/database/migrations",
  "/database/storage",
  "/database/users",
  "/database/realtime",
]);

/** Whether `call` is a preview its page honours (so it changes nothing). */
function isHonouredPreview(call: UiCall): boolean {
  if (call.method !== "POST" || call.fields?.op !== "preview") return false;
  if (!PREVIEW_PAGES.has(call.path)) return false;
  // Setting a user's password runs at once: its preview would carry the password back.
  return !(call.path === "/database/users" && call.fields?.action === "password");
}

/** Why a call is refused before it is sent, or null when it may go. */
export function uiCallRefusal(
  panel: UiPanel,
  call: UiCall,
  apply: boolean,
): string | null {
  if (!/^\/[A-Za-z0-9/_-]*$/.test(call.path) || call.path.includes("//")) {
    return `path must be a UI path such as ${panel.path} (letters, digits, - _ /)`;
  }
  if (panelOf(call.path)?.path !== panel.path) {
    return `${call.path} is not a page of the ${panel.id} panel (${panel.path}…)`;
  }
  if (!["GET", "POST", "DELETE"].includes(call.method)) return "method must be GET, POST or DELETE";
  if (call.method === "GET" || apply) return null;
  if (isHonouredPreview(call)) return null;
  return `${call.method} ${call.path} changes the project. Send it as a preview first ` +
    `(fields.op = "preview", where the panel offers one: it answers with what would change), ` +
    `then call again with apply: true to make the change.`;
}

/** One bridge per project directory, for the life of the MCP server. */
const bridges = new Map<string, UiBridge>();
let bridgeOptions: UiBridgeOptions = {};

/**
 * Configure how the bridges launch the UI (`denext mcp --ui-read-only` / `--ui-offline`). Applies
 * to bridges started afterwards.
 *
 * @param options The UI launch options.
 */
export function setUiBridgeOptions(options: UiBridgeOptions): void {
  bridgeOptions = options;
}

/** Stop every UI child this server started (the MCP server is exiting). */
export async function stopUiBridges(): Promise<void> {
  const stopping = [...bridges.values()].map((bridge) => bridge.stop());
  bridges.clear();
  await Promise.all(stopping);
}

/** The bridge for `dir`, started on first use. */
function bridgeFor(dir: string): UiBridge {
  let bridge = bridges.get(dir);
  if (!bridge) {
    bridge = new UiBridge(dir, bridgeOptions);
    bridges.set(dir, bridge);
  }
  return bridge;
}

/** The form fields of a tool call (strings, or arrays of strings). */
function fieldsOf(raw: unknown): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) {
    if (Array.isArray(v)) out[k] = v.map(String);
    else if (v !== undefined && v !== null) out[k] = String(v);
  }
  return out;
}

/** The query parameters of a tool call. */
function queryOf(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw)) if (v !== undefined && v !== null) out[k] = String(v);
  return out;
}

const CALL_SCHEMA = {
  path: {
    type: "string",
    description: "The page (without /api): the panel's root (default) or a page under it",
  },
  method: { type: "string", enum: ["GET", "POST", "DELETE"], description: "Default GET" },
  query: { type: "object", description: "Query parameters (a GET's filters, a page's state)" },
  fields: {
    type: "object",
    description: "The form fields a POST / DELETE sends, as the panel's form names them " +
      '(`op: "preview"` asks a panel that offers one for the change without making it)',
  },
  apply: {
    type: "boolean",
    description: "Required to send a change that is not a preview",
  },
  timeoutMs: { type: "number", description: "A streamed run's limit (default 120000)" },
  dir: { type: "string", description: "Project directory (default: .)" },
};

/** A tool's reply: the status line, then the body. */
function replyText(call: UiCall, reply: UiReply): { text: string; isError?: boolean } {
  const ok = reply.status < 400;
  return {
    text: `${call.method} ${call.path} → ${reply.status}\n${reply.text}`,
    ...(ok ? {} : { isError: true }),
  };
}

/** The tool for one panel. */
function panelTool(panel: UiPanel, projectDir: (raw: unknown) => string): Tool {
  return {
    name: `denext_ui_${panel.id}`,
    description: `denext ui — ${panel.lead} Calls the panel's JSON twin (/api${panel.path}…) ` +
      "through the running UI's own security chain. GET reads it (and lists what its forms " +
      'take); a change is sent as a preview (fields.op = "preview") or with apply: true.',
    inputSchema: { type: "object", properties: CALL_SCHEMA },
    run: async (args) => {
      const method = typeof args.method === "string" ? args.method.toUpperCase() : "GET";
      const call: UiCall = {
        path: typeof args.path === "string" && args.path ? args.path : panel.path,
        method,
        query: queryOf(args.query),
        fields: fieldsOf(args.fields),
        timeoutMs: typeof args.timeoutMs === "number" ? args.timeoutMs : undefined,
      };
      const refusal = uiCallRefusal(panel, call, args.apply === true);
      if (refusal) return { text: refusal, isError: true };
      return replyText(call, await bridgeFor(projectDir(args.dir)).request(call));
    },
  };
}

/** The overview: the project, the UI's state and every path it serves. */
function overviewTool(projectDir: (raw: unknown) => string): Tool {
  return {
    name: "denext_ui_overview",
    description:
      "denext ui — the project's overview (name, pinned denext, dev server, read-only) " +
      "and every path the UI serves; each panel has its own denext_ui_* tool.",
    inputSchema: {
      type: "object",
      properties: { dir: { type: "string", description: "Project directory (default: .)" } },
    },
    run: async (args) => {
      const call: UiCall = { path: "/overview", method: "GET" };
      return replyText(call, await bridgeFor(projectDir(args.dir)).request(call));
    },
  };
}

/**
 * The `denext ui` tools: the overview, and one per panel (../ui/panels.ts).
 *
 * @param projectDir Resolves the `dir` argument to a project directory.
 * @returns The tools.
 */
export function uiTools(projectDir: (raw: unknown) => string): readonly Tool[] {
  return [overviewTool(projectDir), ...UI_PANELS.map((panel) => panelTool(panel, projectDir))];
}

/** The tool names {@linkcode uiTools} registers (the `ui` group of `--disable`). */
export const UI_TOOL_NAMES: readonly string[] = [
  "denext_ui_overview",
  ...UI_PANELS.map((panel) => `denext_ui_${panel.id}`),
];
