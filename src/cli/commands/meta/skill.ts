// Help text for `denext skill` (implemented in ../skill.ts).

import type { CommandMeta } from "../../lazy-command.ts";

/** `denext skill`. */
export const skillMeta: CommandMeta = {
  name: "skill",
  summary: "Print or install the Denext Agent Skill (SKILL.md) for coding agents",
  usage: "  denext skill print\n" +
    "  denext skill install [--agent agents|claude|codex|cursor|all] [--dir <path>] [--force]",
  positionals: [
    { name: "action", help: "print | install", required: true },
  ],
  flags: [
    {
      name: "agent",
      type: "string",
      valueName: "<name>",
      default: "agents",
      help: "Agent target(s): agents, claude, codex, cursor, or all (comma-separated)",
    },
    {
      name: "dir",
      type: "string",
      valueName: "<path>",
      help: "Install SKILL.md directly into this directory instead of an agent preset",
    },
    {
      name: "force",
      type: "boolean",
      help: "Overwrite an existing SKILL.md",
    },
  ],
  loadsModules: false,
};
