// Help text for `denext drive` (implemented in ../drive.ts).

import type { CommandMeta } from "../../lazy-command.ts";
import { DRIVE_ACTIONS, DRIVE_TARGETS } from "../../../drive/mod.ts";

/** `denext drive`. */
export const driveMeta: CommandMeta = {
  name: "drive",
  summary: "Drive a running web, desktop, Android, or iOS app over CDP/inspector",
  usage:
    "  denext drive <web|desktop|android|ios> <tree|screenshot|tap|type|state|logs|prefer> [args...]\n" +
    "  denext drive web tree [--interactive]\n" +
    "  denext drive web tap @e3  |  --selector '#save'  |  --x 120 --y 240\n" +
    "  denext drive web type @e4 'hello' [--clear] [--submit]\n" +
    "  denext drive desktop state [--component Counter]\n" +
    "  denext drive android screenshot --out screen.png [--device <serial>] [--package <appId>]\n" +
    "  denext drive web prefer --color-scheme dark --reduced-motion reduce --width 390 --height 844",
  positionals: [
    { name: "target", help: `Target platform: ${DRIVE_TARGETS.join(" | ")}`, required: true },
    { name: "action", help: `Action: ${DRIVE_ACTIONS.join(" | ")}`, required: true },
    { name: "args", help: "Action arguments (e.g. @ref / selector / text)", variadic: true },
  ],
  flags: [
    {
      name: "cdp-url",
      type: "string",
      valueName: "<url>",
      help: "Explicit ws:// or http:// DevTools endpoint",
    },
    { name: "port", type: "number", valueName: "<port>", help: "Debugging port override" },
    { name: "device", type: "string", valueName: "<serial>", help: "Android adb device serial" },
    {
      name: "package",
      type: "string",
      valueName: "<appId>",
      help: "Android application package id",
    },
    {
      name: "build-dir",
      type: "string",
      valueName: "<dir>",
      help: "Build directory for freshness check (default: .denext)",
    },
    {
      name: "allow-stale",
      type: "boolean",
      help: "Allow driving even when source files are newer than build output",
    },
    { name: "no-freshness-check", type: "boolean", help: "Skip the stale-build freshness guard" },
    { name: "ref", type: "string", valueName: "<@eN>", help: "Element ref from `tree` (tap/type)" },
    { name: "selector", type: "string", valueName: "<css>", help: "CSS selector (tap/type)" },
    { name: "role", type: "string", valueName: "<role>", help: "ARIA role (tap/type)" },
    { name: "name", type: "string", valueName: "<text>", help: "Accessible name (tap/type)" },
    { name: "x", type: "number", valueName: "<px>", help: "Viewport X coordinate (tap)" },
    { name: "y", type: "number", valueName: "<px>", help: "Viewport Y coordinate (tap)" },
    { name: "clear", type: "boolean", help: "Clear input value before typing (type)" },
    { name: "submit", type: "boolean", help: "Press Enter after typing (type)" },
    {
      name: "component",
      type: "string",
      valueName: "<name>",
      help: "Filter component name (state)",
    },
    {
      name: "out",
      type: "string",
      valueName: "<file>",
      help: "Write screenshot binary to path (screenshot)",
    },
    {
      name: "format",
      type: "string",
      valueName: "<fmt>",
      help: "Screenshot image format: png, jpeg, webp",
    },
    { name: "full-page", type: "boolean", help: "Capture full scrollable page (screenshot)" },
    { name: "interactive", type: "boolean", help: "Include only interactive elements (tree)" },
    {
      name: "wait",
      type: "number",
      valueName: "<ms>",
      help: "Milliseconds to listen for console events (logs)",
    },
    { name: "limit", type: "number", valueName: "<n>", help: "Max log entries or tree nodes" },
    {
      name: "color-scheme",
      type: "string",
      valueName: "<mode>",
      help: "Emulate color scheme: light | dark (prefer)",
    },
    {
      name: "reduced-motion",
      type: "string",
      valueName: "<mode>",
      help: "Emulate motion: reduce | no-preference (prefer)",
    },
    { name: "width", type: "number", valueName: "<px>", help: "Emulate viewport width (prefer)" },
    { name: "height", type: "number", valueName: "<px>", help: "Emulate viewport height (prefer)" },
    { name: "mobile", type: "boolean", help: "Emulate mobile viewport metrics (prefer)" },
  ],
  loadsModules: false,
};
