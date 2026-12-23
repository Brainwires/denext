// `denext skill` — print or install the official Denext Agent Skill (`skills/denext/SKILL.md`)
// into standard coding-agent skill directories (`.agents/skills/denext/SKILL.md`,
// `.claude/skills/denext/SKILL.md`, `.codex/skills/denext/SKILL.md`, `.cursor/skills/denext/SKILL.md`).

import { dirname, join, resolve } from "@std/path";
import type { CommandContext, CommandSpec } from "../command.ts";
import { commandMeta } from "../command-meta.ts";

/** Supported agent skill directory targets. */
export type SkillAgent = "agents" | "claude" | "codex" | "cursor" | "all";

/** Relative skill file path per supported coding agent. */
export const AGENT_SKILL_PATHS: Readonly<Record<Exclude<SkillAgent, "all">, string>> = {
  agents: ".agents/skills/denext/SKILL.md",
  claude: ".claude/skills/denext/SKILL.md",
  codex: ".codex/skills/denext/SKILL.md",
  cursor: ".cursor/skills/denext/SKILL.md",
};

/** All valid `--agent` tokens. */
const SKILL_AGENTS: readonly SkillAgent[] = ["agents", "claude", "codex", "cursor", "all"];

/** Path to the repository's canonical `skills/denext/SKILL.md`. */
const SKILL_SOURCE_URL = new URL("../../../skills/denext/SKILL.md", import.meta.url);

/** Load the canonical `SKILL.md` contents. */
export async function readSkillMarkdown(): Promise<string> {
  return await Deno.readTextFile(SKILL_SOURCE_URL);
}

/** Options for {@linkcode installSkill}. */
export interface InstallSkillOptions {
  /** Base project/workspace directory (default: current directory). */
  readonly baseDir?: string;
  /** Explicit target directory override (`--dir <path>`); writes `<dir>/SKILL.md` (or `<dir>/denext/SKILL.md` if `<dir>` ends in `skills`). */
  readonly dir?: string;
  /** Agent profile(s) to install for (default: `"agents"`). */
  readonly agent?: string;
  /** Overwrite an existing `SKILL.md` if present. */
  readonly force?: boolean;
}

/** Result of {@linkcode installSkill}. */
export interface InstallSkillResult {
  readonly written: string[];
  readonly skipped: string[];
}

function resolveExplicitSkillDir(base: string, dir: string): string[] {
  const target = resolve(base, dir);
  if (target.endsWith("SKILL.md")) return [target];
  if (target.endsWith("/skills") || target.endsWith("\\skills")) {
    return [join(target, "denext", "SKILL.md")];
  }
  return [join(target, "SKILL.md")];
}

function addSkillAgentToken(
  chosen: Set<Exclude<SkillAgent, "all">>,
  tok: string,
): void {
  if (tok === "all") {
    for (const k of Object.keys(AGENT_SKILL_PATHS) as Array<Exclude<SkillAgent, "all">>) {
      chosen.add(k);
    }
    return;
  }
  if (tok in AGENT_SKILL_PATHS) {
    chosen.add(tok as Exclude<SkillAgent, "all">);
    return;
  }
  throw new Error(
    `denext skill install: unknown --agent "${tok}" (expected ${SKILL_AGENTS.join(", ")}).`,
  );
}

/** Resolve `--agent` and `--dir` into concrete `SKILL.md` destination file paths. */
export function resolveSkillDestinations(options: InstallSkillOptions = {}): string[] {
  const base = resolve(options.baseDir ?? ".");
  if (options.dir) return resolveExplicitSkillDir(base, options.dir);
  const rawAgent = (options.agent ?? "agents").trim().toLowerCase();
  const tokens = rawAgent.split(",").map((s) => s.trim()).filter(Boolean);
  const chosen = new Set<Exclude<SkillAgent, "all">>();
  for (const tok of tokens) addSkillAgentToken(chosen, tok);
  if (chosen.size === 0) chosen.add("agents");
  return [...chosen].map((agent) => join(base, AGENT_SKILL_PATHS[agent]));
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

/** Install `skills/denext/SKILL.md` into the resolved target location(s). */
export async function installSkill(
  options: InstallSkillOptions = {},
): Promise<InstallSkillResult> {
  const content = await readSkillMarkdown();
  const destinations = resolveSkillDestinations(options);
  const written: string[] = [];
  const skipped: string[] = [];

  for (const dest of destinations) {
    if (!options.force && await fileExists(dest)) {
      skipped.push(dest);
      continue;
    }
    await Deno.mkdir(dirname(dest), { recursive: true });
    await Deno.writeTextFile(dest, content);
    written.push(dest);
  }

  return { written, skipped };
}

/** Injectable dependencies for {@linkcode runSkillCommand} (used by unit tests). */
export interface SkillCommandDeps {
  readonly log?: (line: string) => void;
  readonly error?: (line: string) => void;
  readonly exit?: (code: number) => never;
}

async function runSkillInstall(ctx: CommandContext, log: (line: string) => void): Promise<void> {
  const result = await installSkill({
    baseDir: ctx.global.cwd ?? ".",
    dir: typeof ctx.flags.dir === "string" ? ctx.flags.dir : undefined,
    agent: typeof ctx.flags.agent === "string" ? ctx.flags.agent : "agents",
    force: ctx.flags.force === true,
  });
  if (ctx.global.json) {
    log(JSON.stringify(result, null, 2));
    return;
  }
  for (const p of result.written) log(`  + installed ${p}`);
  for (const p of result.skipped) log(`  • exists (use --force to overwrite): ${p}`);
}

/** Execute `denext skill` with optional injectable logging and exit hooks. */
export async function runSkillCommand(
  ctx: CommandContext,
  deps: SkillCommandDeps = {},
): Promise<void> {
  const log = deps.log ?? console.log;
  const error = deps.error ?? console.error;
  const exit = deps.exit ?? Deno.exit;
  const action = ctx.positionals[0];
  if (action === "print") {
    log(await readSkillMarkdown());
    return;
  }
  if (action === "install") {
    await runSkillInstall(ctx, log);
    return;
  }
  error(
    `denext skill: unknown action "${
      action ?? ""
    }". Try: denext skill print | denext skill install`,
  );
  exit(1);
}

export const skillCommand: CommandSpec = {
  ...commandMeta("skill"),
  run: (ctx) => runSkillCommand(ctx),
};
