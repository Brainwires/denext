// Help text for `denext verify` (implemented in ../verify.ts).

import type { CommandMeta } from "../../lazy-command.ts";
import { ALL_CHECKS } from "../../../verify/mod.ts";

/** `denext verify`. */
export const verifyMeta: CommandMeta = {
  name: "verify",
  summary: "Audit rendered pages for layout, overflow, occlusion, tap targets, contrast, and a11y",
  usage:
    "  denext verify [url-or-routes...] [--widths 390,768,1280] [--modes light,dark] [--text-scale 1,1.5] [--json]\n" +
    "  denext verify http://localhost:3000/ /pricing --cdp-url http://127.0.0.1:9222",
  positionals: [
    {
      name: "targets",
      help: "URL(s) or route path(s) to audit (default: / against --base-url)",
      variadic: true,
    },
  ],
  flags: [
    {
      name: "base-url",
      type: "string",
      valueName: "<url>",
      default: "http://localhost:3000",
      help: "Base origin for relative route paths (default: http://localhost:3000)",
    },
    {
      name: "cdp-url",
      type: "string",
      valueName: "<url>",
      help:
        "Attach to an existing CDP endpoint (ws://... or http://127.0.0.1:9222) instead of launching Chromium",
    },
    {
      name: "widths",
      type: "string",
      valueName: "<list>",
      default: "390,768,1280",
      help: "Comma-separated viewport widths in px (default: 390,768,1280)",
    },
    {
      name: "modes",
      type: "string",
      valueName: "<list>",
      default: "light,dark",
      help: "Comma-separated color schemes: light, dark (default: light,dark)",
    },
    {
      name: "text-scale",
      type: "string",
      valueName: "<list>",
      default: "1,1.5",
      help: "Comma-separated text scale multipliers (default: 1,1.5)",
    },
    {
      name: "min-tap-target",
      type: "number",
      valueName: "<px>",
      help: "Override minimum tap target size in px (default: 44 on mobile, 24 on desktop)",
    },
    {
      name: "checks",
      type: "string",
      valueName: "<list>",
      help: `Subset of checks to run (${ALL_CHECKS.join(",")})`,
    },
  ],
  loadsModules: false,
};
