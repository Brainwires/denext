// The first-party denext MCP server — exposes denext's tooling to any MCP client (an
// agent, an IDE) so it can write, verify, and scaffold denext correctly.
//
// Transport: newline-delimited JSON-RPC 2.0 over stdio (the MCP stdio transport). No SDK,
// no npm — MCP stdio is a handful of methods over JSON, so it's hand-rolled here to keep
// the framework's zero-runtime-npm promise. Launch it with `denext mcp`; a client is
// configured to run `deno run -A jsr:@denext/denext/cli mcp`.
//
// Tools (see `src/mcp/tools.ts`): `denext_check_snippet` (denext-correctness lint of a code
// string), `denext_import_map` (Next.js→denext import lookup), `denext_generate` (scaffold),
// `denext_doctor` (project health), `denext_codemod` (dry-run migration report). Resources
// expose the AI-authoring guide (AGENTS.md minus its repo-process tail, carried by the docs
// corpus, so it reads offline), the import map and the offline docs (`denext://docs`,
// `denext://docs/<slug>`) so a client can ground itself.
//
// The protocol dispatch is a pure `dispatch(message)` → response so it is unit-testable
// without a real stdio pipe; `runStdioServer` is the thin I/O loop over it.

import { VERSION } from "../version.ts";
import { outsideLockTasks } from "../build/file-lock.ts";
import { IMPORT_RULES } from "./next-denext-map.ts";
import { loadCorpus } from "./rag/corpus.ts";
import { readDocs } from "./rag/read.ts";
import { runTool, setToolRoot, type Tool, TOOLS } from "./tools.ts";
import { stopUiBridges } from "./ui.ts";

/** The MCP protocol revision this server implements. */
const PROTOCOL_VERSION = "2024-11-05";

/** A JSON-RPC 2.0 request or notification (a notification omits `id`). */
export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  // deno-lint-ignore no-explicit-any
  params?: any;
}

/** A JSON-RPC 2.0 response. */
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  // deno-lint-ignore no-explicit-any
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

/** The MCP resources this server exposes (documentation an agent can ground on). */
export const RESOURCES = [
  {
    uri: "denext://guide",
    name: "denext authoring guide (for AI agents)",
    description: "AGENTS.md — the rules that make code denext, not Next, plus common tasks.",
    mimeType: "text/markdown",
  },
  {
    uri: "denext://import-map",
    name: "Next.js → denext import map",
    description: "How each Next.js/React import maps to its denext equivalent.",
    mimeType: "text/markdown",
  },
  {
    uri: "denext://docs",
    name: "denext docs index",
    description: "Every denext docs page (offline). Read one as denext://docs/<slug> or " +
      "denext://docs/<slug>#<anchor> — the same text denext_read_docs returns.",
    mimeType: "text/markdown",
  },
] as const;

/** The `denext://docs` resource body: every page with its slug. */
async function docsIndexMarkdown(): Promise<string> {
  const { pages } = await loadCorpus();
  const rows = pages.map((p) => `- \`denext://docs/${p.slug}\` — ${p.title}`);
  return `# denext docs\n\nRead a page as \`denext://docs/<slug>\` (one section: ` +
    `\`denext://docs/<slug>#<anchor>\`), or call denext_read_docs / denext_search_docs.\n\n${
      rows.join("\n")
    }\n`;
}

/** Render the import map as a Markdown table (the `denext://import-map` resource body). */
function importMapMarkdown(): string {
  const rows = IMPORT_RULES.map((r) => {
    const note = r.note ? r.note.replace(/\|/g, "\\|") : "";
    return `| \`${r.from}\` | \`${r.to}\` | ${note} |`;
  });
  return `# Next.js → denext import map\n\n| Next.js / React | denext | Notes |\n| --- | --- | --- |\n${
    rows.join("\n")
  }\n`;
}

/** Read one resource's body by URI (throws for an unknown URI). */
async function readResource(uri: string): Promise<{ mimeType: string; text: string }> {
  if (uri === "denext://guide") {
    const { guide } = await loadCorpus();
    if (!guide) throw new Error("the docs corpus carries no authoring guide");
    return { mimeType: "text/markdown", text: guide };
  }
  if (uri === "denext://import-map") {
    return { mimeType: "text/markdown", text: importMapMarkdown() };
  }
  if (uri === "denext://docs") {
    return { mimeType: "text/markdown", text: await docsIndexMarkdown() };
  }
  if (uri.startsWith("denext://docs/")) {
    const read = await readDocs(uri.slice("denext://docs/".length));
    if (read.isError) throw new Error(`unknown docs page: ${uri}`);
    return { mimeType: "text/markdown", text: read.text };
  }
  throw new Error(`unknown resource: ${uri}`);
}

/** The server's own name/version (the framework's `VERSION` constant: no file read). */
function serverInfo(): { name: string; version: string } {
  return { name: "denext", version: VERSION };
}

/** A JSON-RPC error response. */
function rpcError(
  id: JsonRpcResponse["id"],
  code: number,
  message: string,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** The tool descriptors for `tools/list` (name/description/schema only). */
function toolList(tools: readonly Tool[]) {
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }));
}

/**
 * Handle one parsed JSON-RPC message and produce its response.
 *
 * @param msg The parsed request or notification.
 * @param tools The active tool set — `tools/list` advertises exactly these and `tools/call`
 *   resolves against them, so a tool disabled via `--disable` is neither listed nor callable.
 *   Defaults to every registered tool.
 * @returns The response to write, or `null` for a notification (no reply).
 */
export async function dispatch(
  msg: JsonRpcRequest,
  tools: readonly Tool[] = TOOLS,
): Promise<JsonRpcResponse | null> {
  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
    return rpcError(null, -32600, "invalid request");
  }
  const id = msg.id ?? null;
  // Notifications (JSON-RPC 2.0: omitted `id`, or `notifications/*`) get no response.
  if (msg.method.startsWith("notifications/") || !("id" in msg) || msg.id === undefined) {
    return null;
  }

  switch (msg.method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: serverInfo(),
        },
      };
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: toolList(tools) } };
    case "tools/call": {
      const name = msg.params?.name as string;
      const result = await runTool(name, msg.params?.arguments ?? {}, tools);
      return { jsonrpc: "2.0", id, result };
    }
    case "resources/list":
      return { jsonrpc: "2.0", id, result: { resources: RESOURCES } };
    case "resources/read": {
      const uri = msg.params?.uri as string;
      try {
        const { mimeType, text } = await readResource(uri);
        return { jsonrpc: "2.0", id, result: { contents: [{ uri, mimeType, text }] } };
      } catch (e) {
        return rpcError(id, -32602, (e as Error).message);
      }
    }
    case "prompts/list":
      return { jsonrpc: "2.0", id, result: { prompts: [] } };
    default:
      return rpcError(id, -32601, `method not found: ${msg.method}`);
  }
}

/** Options for the stdio server: injectable byte streams (for tests) + the active tool set. */
export interface StdioStreams {
  /** Newline-delimited JSON-RPC input. Defaults to `Deno.stdin.readable`. */
  input?: ReadableStream<Uint8Array>;
  /** Sink for each encoded response line. Defaults to writing to `Deno.stdout`. */
  output?: (bytes: Uint8Array) => unknown | Promise<unknown>;
  /** The tools to expose (e.g. after `--disable` filtering). Defaults to every tool. */
  tools?: readonly Tool[];
}

/**
 * Run the MCP server over stdio: read newline-delimited JSON-RPC from stdin, dispatch each
 * message, and write responses to stdout. Returns when the input closes. The streams are
 * injectable so the transport (framing, parse/internal errors, the OOM guard) is testable
 * without a real stdio pipe; `tools` narrows the exposed tool set.
 */
export async function runStdioServer(streams: StdioStreams = {}): Promise<void> {
  // Over the wire, every tool's `dir` is confined to the launch directory (see setToolRoot).
  const prevRoot = setToolRoot(Deno.cwd());
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const input = streams.input ?? Deno.stdin.readable;
  const sink = streams.output ?? ((bytes: Uint8Array) => Deno.stdout.write(bytes));
  const tools = streams.tools ?? TOOLS;
  const write = (res: JsonRpcResponse) => sink(encoder.encode(JSON.stringify(res) + "\n"));

  // A single JSON-RPC message is small; cap the pending buffer so a client that streams a
  // huge payload with no newline can't grow it without bound (OOM guard). Once a line overflows,
  // stay in `dropping` state until its terminating `\n` so the tail cannot be smuggled as a
  // second message.
  const MAX_LINE = 8 * 1024 * 1024;
  let state: { kind: "buffering"; buf: string } | { kind: "dropping" } = {
    kind: "buffering",
    buf: "",
  };
  try {
    for await (const chunk of input) {
      let text = decoder.decode(chunk, { stream: true });
      if (state.kind === "dropping") {
        const nl = text.indexOf("\n");
        if (nl < 0) continue;
        state = { kind: "buffering", buf: text.slice(nl + 1) };
      } else {
        state.buf += text;
      }
      text = "";
      let nl = state.buf.indexOf("\n");
      while (nl >= 0) {
        const raw = state.buf.slice(0, nl);
        state.buf = state.buf.slice(nl + 1);
        nl = state.buf.indexOf("\n");
        if (raw.length > MAX_LINE) {
          await write(rpcError(null, -32700, "message too large"));
          continue;
        }
        const line = raw.trim();
        if (!line) continue;
        // Outside every lock task: a tool that locks the project (doctor's probe, a route render)
        // runs as its own task, whatever context an earlier call's `import()` left behind.
        await outsideLockTasks(() => handleLine(line, write, tools));
      }
      if (state.buf.length > MAX_LINE) {
        await write(rpcError(null, -32700, "message too large"));
        state = { kind: "dropping" };
      }
    }
  } finally {
    setToolRoot(prevRoot);
    await stopUiBridges();
  }
}

/** Parse one stdin line as JSON-RPC, dispatch it against `tools`, and write any response. */
async function handleLine(
  line: string,
  write: (res: JsonRpcResponse) => unknown,
  tools: readonly Tool[],
): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    await write(rpcError(null, -32700, "parse error"));
    return;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    await write(rpcError(null, -32600, "invalid request"));
    return;
  }
  const msg = parsed as JsonRpcRequest;
  try {
    const res = await dispatch(msg, tools);
    if (res) await write(res);
  } catch (e) {
    await write(rpcError(msg.id ?? null, -32603, `internal error: ${(e as Error).message}`));
  }
}
