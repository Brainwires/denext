// `denext desktop add sidecar …` appends a backend to desktop.sidecars instead.
// `denext desktop add <capability...>`: enable Deno Desktop capabilities in desktop.capabilities
// (./../../build/desktop-capabilities.ts). `--list` prints the table, `--dry-run` prints the
// config diff and the permissions without writing. Wired into `denext desktop` as the `add`
// action; the flags below are spread into that command's flag list.

import { resolve } from "@std/path";
import type { CommandContext } from "../command.ts";
import type { SidecarRunMode } from "@denext/desktop/sidecar";
import { addDesktopSidecar } from "../../build/desktop-sidecar-add.ts";
import {
  addDesktopCapabilities,
  type AddDesktopCapabilitiesReport,
  DESKTOP_CAPABILITIES,
  formatDesktopAddReport,
  formatDesktopCapabilityTable,
} from "../../build/desktop-capabilities.ts";

/**
 * `denext desktop add sidecar --name <n> (--entry <module> [--node-modules <dir>] [--detached] |
 * --exec <p>)`.
 */
async function desktopAddSidecar(ctx: CommandContext, dir: string): Promise<void> {
  const dryRun = ctx.flags["dry-run"] === true;
  const str = (k: string) => ctx.flags[k] as string | undefined;
  try {
    const report = await addDesktopSidecar({
      dir,
      name: str("name") ?? "",
      ...(str("entry") !== undefined ? { entry: str("entry") } : {}),
      ...(str("mode") !== undefined ? { mode: str("mode") as SidecarRunMode } : {}),
      ...(str("node-modules") !== undefined ? { nodeModules: str("node-modules") } : {}),
      ...(str("exec") !== undefined ? { exec: str("exec") } : {}),
      ...(str("ready") !== undefined ? { ready: str("ready") } : {}),
      proxy: ctx.flags.proxy === true,
      detached: ctx.flags.detached === true,
      dryRun,
    });
    if (ctx.global.json) return console.log(JSON.stringify(report));
    console.log(
      `\n  denext desktop add sidecar${dryRun ? " --dry-run (nothing changed)" : ""}\n\n` +
        report.diff + "\n" + report.notes.map((n) => `  • ${n}`).join("\n") + "\n",
    );
  } catch (err) {
    console.error(
      `denext desktop add sidecar: ${err instanceof Error ? err.message : String(err)}`,
    );
    Deno.exit(1);
  }
}

/**
 * `denext desktop add <capability...> [--dry-run] [--list]`: capabilities are the positionals
 * after `add`; the project is `dir` (`--cwd`, default the current directory, or a workspace
 * root's app).
 *
 * @param ctx The parsed command line.
 * @param dir The project directory.
 */
export async function desktopAdd(
  ctx: CommandContext,
  dir: string = resolve(ctx.global.cwd ?? "."),
): Promise<void> {
  if (ctx.positionals[1] === "sidecar") return await desktopAddSidecar(ctx, dir);
  if (ctx.flags.list === true) {
    if (ctx.global.json) return console.log(JSON.stringify(DESKTOP_CAPABILITIES));
    console.log(
      "\n  denext desktop add <capability...>\n\n" +
        `  ${"name".padEnd(15)}${"config key".padEnd(15)}${"trust".padEnd(8)}what it enables\n` +
        formatDesktopCapabilityTable() + "\n",
    );
    return;
  }
  const dryRun = ctx.flags["dry-run"] === true;
  let report: AddDesktopCapabilitiesReport;
  try {
    const rpIds = typeof ctx.flags["rp-id"] === "string"
      ? (ctx.flags["rp-id"] as string).split(",").filter((id) => id.trim() !== "")
      : [];
    const midiSysex = ctx.flags.sysex === true;
    report = await addDesktopCapabilities({
      capabilities: ctx.positionals.slice(1),
      dir,
      dryRun,
      ...rpIds.length ? { passkeyRpIds: rpIds } : {},
      ...midiSysex ? { midiSysex: true } : {},
    });
  } catch (err) {
    console.error(`denext desktop add: ${err instanceof Error ? err.message : String(err)}`);
    Deno.exit(1);
  }
  if (ctx.global.json) return console.log(JSON.stringify(report));
  console.log(
    `\n  denext desktop add${dryRun ? " --dry-run (nothing changed)" : ""}\n\n` +
      formatDesktopAddReport(report, dryRun) + "\n",
  );
}
