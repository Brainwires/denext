// `denext ui` — the project-management GUI, served on loopback by the CLI (the `vue ui` model).
//
// It ships inside the package, works on a fresh clone, and never evaluates the project's own
// modules: every piece of work it does — including discovering the verbs the project
// contributes, which is `denext commands --json` in a child — goes out as a `deno` subprocess
// (`src/ui/proc.ts`), so the verb is `loadsModules: false` and neither the bundler nor the
// user's config ever enters this process's module graph.
//
// The server is stopped through an AbortController (SIGINT/SIGTERM, or a test's own signal) —
// this verb never calls `Deno.exit` from inside the running server, so a caller driving `run`
// directly gets a clean resolution instead of a torn-down process.

import type { CommandContext, CommandSpec } from "../command.ts";
import { projectDir } from "../shared.ts";
import { installShutdown } from "../shutdown.ts";
import { workspaceVerbTarget } from "../../build/workspace-imports.ts";
import { loadUiPackage } from "../ui-package.ts";
import { DEFAULT_UI_PORT, type UiServer, type UiServerOptions } from "../ui-wire.ts";
import { commandMeta } from "../command-meta.ts";

/**
 * The servers this verb currently has running. `run` resolves only when its server drains, so a
 * caller that drives it directly — a test, or an embedder that is not a terminal — needs a
 * handle to stop one without signalling the whole process.
 */
export const activeUiServers = new Set<UiServer>();

/**
 * The human banner (suppressed by `--json` and `--quiet`).
 *
 * @param url The handshake URL the server is serving.
 * @param dir The project directory.
 * @param modes `--read-only` and `--offline`, each announced on its own line when on.
 * @returns The banner text, ready for `console.log`.
 */
export function uiBanner(
  url: string,
  dir: string,
  modes: { readonly readOnly: boolean; readonly offline: boolean },
): string {
  return `\n  denext ui  ▸  ${dir}\n` +
    `  ${url}\n` +
    (modes.readOnly ? "  read-only — every change is refused\n" : "") +
    (modes.offline
      ? "  offline — nothing the UI starts reaches the network; deno task, denext dev and\n" +
        "  plugin add/remove are refused\n"
      : "") +
    "  The link carries a single-use token; it is exchanged for a session cookie and then\n" +
    "  refused, so the URL in your shell history is not a second way in.\n" +
    `  Ctrl+C to stop.\n`;
}

/**
 * The port `--port` asked for, or `undefined` when the flag was not given. An explicit port is
 * a requirement, not a hint: the caller gets {@linkcode DEFAULT_UI_PORT} with a bounded
 * fall-forward, and an explicit one fails loudly when it is taken.
 */
function uiPort(ctx: CommandContext): number | undefined {
  const raw = ctx.flags.port;
  const ok = typeof raw === "number" && Number.isInteger(raw) && raw >= 0 &&
    raw < 65536;
  return ok ? raw as number : undefined;
}

/**
 * The {@linkcode startUiServer} options a parsed `denext ui` invocation asks for — `--offline`
 * among them, which keeps the UI and every denext-CLI process it starts off the network — a
 * process a project verb spawns on its own is not reached (it combines freely with
 * `--read-only`).
 *
 * @param ctx The parsed command line.
 * @param signal The shutdown signal (SIGINT/SIGTERM, or a test's own).
 * @returns The options to start the server with.
 */
export function uiServerOptions(
  ctx: CommandContext,
  signal: AbortSignal,
): UiServerOptions {
  const port = uiPort(ctx);
  return {
    dir: projectDir(ctx),
    port: port ?? DEFAULT_UI_PORT,
    strictPort: port !== undefined,
    token: typeof ctx.flags.token === "string" ? ctx.flags.token : undefined,
    readOnly: ctx.flags["read-only"] === true,
    offline: ctx.flags.offline === true,
    uiDev: ctx.flags["ui-dev"] === true,
    signal,
  };
}

/**
 * The options with the project a workspace root stands for: `denext ui` pointed at a
 * `denext create --monorepo` root serves its app (said on stderr), and with several apps it exits
 * naming them, so the UI never edits a config or scaffolds a shell into the root.
 *
 * @param options The options {@linkcode uiServerOptions} parsed.
 * @returns The options to start the server with.
 */
export async function uiTargetOptions(options: UiServerOptions): Promise<UiServerOptions> {
  const target = await workspaceVerbTarget(options.dir, { command: "denext ui" });
  if ("error" in target) {
    console.error(`denext ui: ${target.error}`);
    Deno.exit(1);
  }
  if (target.app) console.error(`  denext ui: workspace root — serving its app ${target.app}`);
  return { ...options, dir: target.dir };
}

export const uiCommand: CommandSpec = {
  ...commandMeta("ui"),
  run: async (ctx) => {
    const controller = new AbortController();
    const options = await uiTargetOptions(uiServerOptions(ctx, controller.signal));
    const stopTrapping = installShutdown(controller);
    const { openBrowser, startUiServer } = await loadUiPackage().catch((err) => {
      stopTrapping();
      throw err;
    });
    const server = await startUiServer(options).catch((err) => {
      stopTrapping();
      throw err;
    });
    activeUiServers.add(server);
    try {
      if (ctx.global.json) {
        console.log(
          JSON.stringify({
            url: server.url,
            port: server.port,
            token: server.token,
          }),
        );
      } else if (!ctx.global.quiet) {
        console.log(uiBanner(server.url, options.dir, {
          readOnly: options.readOnly === true,
          offline: options.offline === true,
        }));
      }
      if (ctx.flags["no-open"] !== true && !(await openBrowser(server.url))) {
        console.log(`  Couldn't launch a browser — open ${server.url} yourself.`);
      }
      await server.finished;
    } catch (err) {
      controller.abort();
      await server.finished.catch(() => {});
      throw err;
    } finally {
      activeUiServers.delete(server);
      stopTrapping(); // a server stopped another way than a signal leaves none trapped
    }
  },
};
