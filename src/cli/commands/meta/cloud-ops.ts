// The help text of `denext env`, `denext logs` and `denext domains`, implemented in
// ../cloud-ops.ts. Edit here, then run `deno task gen:command-table`.

import type { CommandMeta } from "../../lazy-command.ts";

const APP_FLAG = {
  name: "app",
  type: "string" as const,
  valueName: "<slug>",
  help: "Denext Cloud app slug (default: project directory name)",
};

/** `denext env`. */
export const envMeta: CommandMeta = {
  name: "env",
  summary: "Manage encrypted Denext Cloud environment variables (ls, set, rm)",
  usage: [
    "Usage: denext env <ls | set KEY=VALUE... | rm KEY> [--app <slug>]",
    "",
    "  ls              List variable keys configured on the app",
    "  set KEY=VALUE   Encrypt and store one or more environment variables",
    "  rm KEY          Remove an environment variable",
  ].join("\n"),
  positionals: [
    { name: "action", help: "ls | set | rm (default: ls)" },
    { name: "args", help: "set: KEY=VALUE...; rm: KEY", variadic: true },
  ],
  flags: [APP_FLAG],
};

/** `denext logs`. */
export const logsMeta: CommandMeta = {
  name: "logs",
  summary: "Stream deployment logs from Denext Cloud",
  usage: "Usage: denext logs [--follow] [--deployment <id>] [--app <slug>]",
  flags: [
    { name: "follow", alias: "f", type: "boolean", help: "Stream live log output via SSE" },
    {
      name: "deployment",
      type: "string",
      valueName: "<id>",
      help: "Deployment ID (default: latest deployment for the app)",
    },
    APP_FLAG,
  ],
};

/** `denext domains`. */
export const domainsMeta: CommandMeta = {
  name: "domains",
  summary: "Manage custom domains on Denext Cloud (ls, add, verify, rm)",
  usage: [
    "Usage: denext domains <ls | add <host> | verify <host> | rm <host>> [--app <slug>]",
    "",
    "  ls             List custom domains attached to the app",
    "  add <host>     Register a custom domain and print its DNS TXT verification record",
    "  verify <host>  Verify DNS TXT ownership for a pending custom domain",
    "  rm <host>      Remove a custom domain from the app",
  ].join("\n"),
  positionals: [
    { name: "action", help: "ls | add | verify | rm (default: ls)" },
    { name: "host", help: "add / verify / rm: custom domain hostname" },
  ],
  flags: [APP_FLAG],
};
