// The help text of `denext login`, `denext logout` and `denext whoami`, implemented in
// ../cloud-auth.ts. Edit here, then run `deno task gen:command-table`.

import type { CommandMeta } from "../../lazy-command.ts";

/** `denext login`. */
export const loginMeta: CommandMeta = {
  name: "login",
  summary: "Authenticate the CLI with Denext Cloud (cloud.denext.dev)",
  usage: [
    "Usage: denext login [--api-url <url>] [--token <token>]",
    "",
    "Starts an RFC 8628 device-code login flow against Denext Cloud, prints the user code",
    "and verification URL, and saves the scoped API token to ~/.config/denext/credentials.json",
    "(mode 0600). With --token, verifies the token via /v1/whoami and stores it directly.",
  ].join("\n"),
  flags: [
    {
      name: "api-url",
      type: "string",
      valueName: "<url>",
      help: "Denext Cloud API origin (default: https://cloud.denext.dev or $DENEXT_CLOUD_URL)",
    },
    {
      name: "token",
      type: "string",
      valueName: "<token>",
      help: "Store an existing Denext Cloud API token directly (verified via /v1/whoami)",
    },
  ],
};

/** `denext logout`. */
export const logoutMeta: CommandMeta = {
  name: "logout",
  summary: "Sign out of Denext Cloud and remove stored CLI credentials",
  usage: "Usage: denext logout\n\nClears ~/.config/denext/credentials.json.",
};

/** `denext whoami`. */
export const whoamiMeta: CommandMeta = {
  name: "whoami",
  summary: "Show the signed-in Denext Cloud account, workspace, plan and quotas",
  usage: "Usage: denext whoami [--json]\n\nCalls /v1/whoami and prints account and tier quotas.",
};
