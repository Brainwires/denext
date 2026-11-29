// The denext CLI command framework — a declarative subcommand + flag registry
// that replaces the hand-rolled `switch` + ad-hoc `Deno.args.includes(...)`
// scanning the CLI used through 1.x.
//
// A command declares its flags and positionals as data (so `--help`, "did you
// mean" suggestions, and shell completions are all derived, not hand-maintained),
// and the same {@linkcode CommandSpec} shape is what a plugin contributes through
// the plugin contract's `addCommand` seam — so first-party and plugin verbs share
// one parser, one help renderer, and one dispatch path.
//
// This module is deliberately dependency-free (no build/server imports) so it can
// be unit-tested in isolation and imported from the plugin surface without dragging
// the toolchain in. (`edit-distance` is a pure, zero-dependency leaf util.)

import { editDistance } from "../utils/edit-distance.ts";

/**
 * A project CLI verb name: lowercase, digits and dashes, starting with a letter. The grammar
 * `denext.config.ts`'s `commands:` validation enforces (`src/server/config-validate.ts`), and
 * what the help cache accepts back from disk.
 */
export const VERB_NAME = /^[a-z][a-z0-9-]*$/;

/**
 * `text` with every control character removed — C0 (`\x00`–`\x1f`), DEL and C1
 * (`\x7f`–`\x9f`). A verb name or summary is project content on its way to the terminal:
 * ESC opens every ANSI/OSC sequence (cursor moves, line clears, title changes, hyperlinks),
 * and removing the control bytes disarms them all while keeping the words.
 *
 * @param text Text a project wrote.
 * @returns The same text, printable characters only.
 */
export function plainText(text: string): string {
  // deno-lint-ignore no-control-regex
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

/** One verb a project contributes, as {@linkcode CommandRegistry.formatHelp} lists it. */
export interface ProjectVerb {
  /** The verb, as in `denext <name>`. */
  readonly name: string;
  /** Its one-line summary. */
  readonly summary: string;
}

/** The value kind a flag carries. A `boolean` flag is a bare presence switch. */
export type FlagType = "boolean" | "string" | "number";

/** A declarative flag on a {@linkcode CommandSpec} (or a global flag). */
export interface FlagSpec {
  /** Long name without the leading `--` (e.g. `"port"` for `--port`). */
  readonly name: string;
  /** Optional single-character alias without the leading `-` (e.g. `"p"`). */
  readonly alias?: string;
  /** Additional long names that resolve to this flag (e.g. `["hostname"]`). */
  readonly altNames?: readonly string[];
  /** Value kind. `boolean` flags take no value (presence = `true`). */
  readonly type: FlagType;
  /** Default applied when the flag is absent. */
  readonly default?: string | number | boolean;
  /** One-line help shown under `--help`. */
  readonly help: string;
  /** Value placeholder for help/usage of a valued flag (e.g. `"<port>"`). */
  readonly valueName?: string;
  /**
   * A `string` flag that may be given more than once: every value is kept, joined with `,`
   * (`--x a --x b` reads as `"a,b"`), so a repeated flag and a comma-separated one read the
   * same. Without it the last value wins.
   */
  readonly repeatable?: boolean;
  /**
   * A `string` / `number` flag whose value is optional: `--name` alone reads as `true`, and only
   * the inline form `--name=value` carries a value (a following token is never taken as its
   * value, so `--name ./dir` leaves `./dir` a positional). Its {@linkcode valueName} is written
   * against the name in help (`--inspect-renderer[=<addr>]`), so spell it with the brackets.
   */
  readonly optionalValue?: boolean;
}

/** A declarative positional argument on a {@linkcode CommandSpec}. */
export interface PositionalSpec {
  /** Display name (e.g. `"dir"`). */
  readonly name: string;
  /** One-line help. */
  readonly help: string;
  /** Whether omitting it is an error. */
  readonly required?: boolean;
  /** Whether it soaks up all remaining positionals. */
  readonly variadic?: boolean;
}

/** Global flags recognized on every command, parsed out before command flags. */
export interface GlobalFlags {
  /** `--cwd <path>` — run as if invoked from this directory. */
  readonly cwd?: string;
  /**
   * `--config <path>` — the config file a {@linkcode CommandSpec.usesConfig} verb reads: Deno's
   * (`deno.json`) for a verb that forwards to Deno, the denext config for `export`.
   */
  readonly config?: string;
  /** `--json` — machine-readable output where a command supports it. */
  readonly json: boolean;
  /** `--verbose` — extra diagnostic output. */
  readonly verbose: boolean;
  /** `--quiet` — suppress non-essential output. */
  readonly quiet: boolean;
}

/** The parsed invocation handed to a command's {@linkcode CommandSpec.run}. */
export interface CommandContext {
  /** Positional arguments in order (command name already stripped). */
  readonly positionals: string[];
  /** Resolved flag values keyed by long name (defaults applied). */
  readonly flags: Readonly<Record<string, string | number | boolean>>;
  /** Global flag values. */
  readonly global: GlobalFlags;
  /**
   * Pass-through tokens: everything after a literal `--`, plus (for a
   * {@linkcode CommandSpec.passthrough} command) any unrecognized flags and the `--` itself. A
   * verb that is not passthrough ignores a `--` that comes first (a task runner's), and parses
   * what follows as its own.
   * Forwarded verbatim to an underlying subprocess by wrapping verbs (`test`, `lint`, …).
   */
  readonly rest: string[];
}

/**
 * The locks a {@linkcode CommandSpec} takes for one invocation — Cargo's build-dir /
 * artifact-dir split over a denext project. Output paths are relative to `projectDir`.
 */
export interface CommandLocks {
  /** The project whose `.denext/` holds the lock files. */
  readonly projectDir: string;
  /**
   * The build directory (`.denext/`): `exclusive` for a verb that writes it (`build`,
   * `export`), `shared` for one that only reads it (`doctor`, unless its probe may run plugin prepare
   * steps); omitted, it is not locked.
   */
  readonly buildDir?: "shared" | "exclusive";
  /** Output directories the verb writes (locked exclusive): `out`, `coverage`. */
  readonly outputDirs?: readonly string[];
  /**
   * Output directories of a verb that spawns a `denext export` child (`dist`, `dist/mobile`),
   * locked exclusive BEFORE the build directory so the child can take it.
   */
  readonly packageDirs?: readonly string[];
}

/** A first-class denext CLI verb. */
export interface CommandSpec {
  /** The verb (e.g. `"dev"`). */
  readonly name: string;
  /** One-line summary for the top-level help table. */
  readonly summary: string;
  /** Optional multi-line usage/detail shown under the command's own `--help`. */
  readonly usage?: string;
  /** Alternate names that dispatch to this command. */
  readonly aliases?: readonly string[];
  /** Declarative flags. */
  readonly flags?: readonly FlagSpec[];
  /** Declarative positionals (for help/usage; parsing collects all positionals). */
  readonly positionals?: readonly PositionalSpec[];
  /**
   * When true, this verb loads user modules and therefore needs `.env` loaded and
   * the CSS/module-resolution re-exec applied before {@linkcode run} (the 1.x
   * `MODULE_COMMANDS` gate, now declared per command).
   */
  readonly loadsModules?: boolean;
  /**
   * The `.env` tier this verb loads when neither `DENEXT_ENV` nor `NODE_ENV` says otherwise.
   * `build`, `export` and `start` are production verbs: without this, `deno task start` read
   * `.env.development` and never `.env.production`, because the env files are loaded before
   * `start` marks the process as production.
   */
  readonly envTier?: "production";
  /**
   * Override how the module gate (and env loading) derive the project directory.
   * Defaults to the first positional; a verb whose first positional is not the dir
   * (e.g. `desktop <action> [dir]`) supplies this. Only consulted when
   * {@linkcode loadsModules} is set.
   */
  readonly moduleDir?: (ctx: CommandContext) => string;
  /**
   * Whether this invocation of a {@linkcode loadsModules} verb loads no user modules (an action
   * that only inspects the project), so it runs without `.env` loading and the re-execs, which
   * import the project's config.
   */
  readonly inspectsOnly?: (ctx: CommandContext) => boolean;
  /**
   * The project directories this invocation writes or reads, locked Cargo-style for the whole
   * of {@linkcode run} (OS file locks in `.denext/`; a second invocation prints `Blocking
   * waiting for file lock on build directory .denext` and waits). Return `undefined` for an
   * invocation that touches no build output. Taken after the re-exec gate, in the process that
   * runs the command. It may resolve asynchronously (a verb whose lock mode depends on the
   * project, such as `doctor`).
   */
  readonly locks?: (
    ctx: CommandContext,
  ) => CommandLocks | undefined | Promise<CommandLocks | undefined>;
  /**
   * When true, unrecognized flags are collected into {@linkcode CommandContext.rest}
   * instead of erroring — for verbs that forward to a `deno` subcommand.
   */
  readonly passthrough?: boolean;
  /** Hide from the top-level help table (still runnable). */
  readonly hidden?: boolean;
  /**
   * Whether this verb reads the global `--config <path>`: a verb that forwards to Deno hands it to
   * Deno as its config file (`test`, `lint`, `task`, …), and `export` exports with that denext
   * config. A first-party verb without it refuses `--config` instead of ignoring it (a plugin's or
   * the project's verb receives it in {@linkcode CommandContext.global} either way).
   */
  readonly usesConfig?: boolean;
  /**
   * Where this verb came from, for help grouping: `"core"` (a first-party denext
   * verb — also the meaning of leaving it unset), `"plugin"` (contributed through a
   * plugin's `addCommand`), or `"project"` (a `commands:` entry in the project's
   * `denext.config.ts`). Stamped by the loader, not by the author of the spec; a
   * non-core value moves the verb into the help's "Project commands" section.
   */
  readonly source?: "core" | "plugin" | "project";
  /** The command implementation. */
  run(ctx: CommandContext): void | Promise<void>;
}

/** Whether a spec belongs in help's "Project commands" section (not a core verb). */
function isProjectSourced(spec: CommandSpec): boolean {
  return (spec.source ?? "core") !== "core";
}

/** The global flags every command accepts, as data (drives parsing + help). */
export const GLOBAL_FLAGS: readonly FlagSpec[] = [
  {
    name: "cwd",
    type: "string",
    valueName: "<path>",
    help: "Run as if from this directory",
  },
  {
    name: "config",
    type: "string",
    valueName: "<path>",
    help:
      "Config file: Deno's for the verbs that run Deno (test, lint, fmt, check, task, add, …), " +
      "the denext config for export; other verbs refuse it",
  },
  {
    name: "json",
    type: "boolean",
    help: "Machine-readable output where supported",
  },
  { name: "verbose", type: "boolean", help: "Extra diagnostic output" },
  { name: "quiet", type: "boolean", help: "Suppress non-essential output" },
];

/** The outcome of parsing an argv against the registry. */
export type ParseOutcome =
  | {
    readonly kind: "run";
    readonly command: CommandSpec;
    readonly ctx: CommandContext;
  }
  | { readonly kind: "help"; readonly command?: CommandSpec }
  | { readonly kind: "version" }
  | {
    readonly kind: "error";
    readonly message: string;
    readonly suggestion?: string;
    /**
     * Set when the error is an unknown verb: that verb and its index in the argv, so the CLI can
     * hand the invocation to Deno (`denext compile …`, `denext main.ts`) before reporting it.
     */
    readonly unknownVerb?: { readonly name: string; readonly index: number };
    /** A further line of advice, printed under the suggestion. */
    readonly hint?: string;
  };

/** Coerce a raw string to a flag's declared type, or throw a usage error. */
function coerce(spec: FlagSpec, raw: string): string | number | boolean {
  if (spec.type === "number") {
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      throw new Error(`--${spec.name} expects a number, got "${raw}"`);
    }
    return n;
  }
  if (spec.type === "boolean") return raw !== "false" && raw !== "0";
  return raw;
}

/**
 * The closest name in `candidates` to `input` within a small edit-distance
 * threshold (scaled to the input length), or `undefined` when nothing is close —
 * powering "did you mean" hints for both unknown verbs and unknown flags.
 */
export function suggest(
  input: string,
  candidates: readonly string[],
): string | undefined {
  let best: string | undefined;
  let bestDist = Infinity;
  const threshold = Math.max(2, Math.floor(input.length / 2));
  for (const c of candidates) {
    const d = editDistance(input, c);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best !== undefined && bestDist <= threshold ? best : undefined;
}

/** `denext runtime <action>` → its `denext runtime` equivalent. */
const TOOLCHAIN_ACTIONS: Readonly<Record<string, string>> = {
  status: "version",
  install: "install",
  path: "path",
  link: "link",
  unlink: "unlink",
  uninstall: "uninstall",
  prune: "prune",
};

/**
 * Verbs denext removed, each with the command that replaced it (for the action given, when there
 * is one): never an alias, only the "did you mean" of their unknown-command error.
 */
const RETIRED_VERBS: Readonly<Record<string, (action: string | undefined) => string>> = {
  toolchain: (action) => `denext runtime ${TOOLCHAIN_ACTIONS[action ?? ""] ?? "version"}`,
};

/** The line under a retired verb's suggestion. */
const RETIRED_HINT: Readonly<Record<string, string>> = {
  toolchain:
    "The toolchain verb is now `denext runtime` (`denext runtime --help` lists its actions).",
};

/**
 * The error for a verb nothing registers: a retired verb names its replacement (for the action
 * given), any other the closest known name within reach.
 */
function unknownVerbOutcome(
  verb: string,
  at: number,
  after: string[],
  known: readonly string[],
): ParseOutcome {
  const base = { kind: "error" as const, message: `unknown command "${verb}"` };
  const unknownVerb = { name: verb, index: at };
  if (Object.hasOwn(RETIRED_VERBS, verb)) {
    const suggestion = RETIRED_VERBS[verb](after[verbIndex(after)]);
    return { ...base, suggestion, hint: RETIRED_HINT[verb], unknownVerb };
  }
  const near = suggest(verb, known);
  return { ...base, suggestion: near ? `denext ${near}` : undefined, unknownVerb };
}

/** A registry of commands with parsing, dispatch, and help rendering. */
export class CommandRegistry {
  readonly #byName = new Map<string, CommandSpec>();
  readonly #canonical: CommandSpec[] = [];

  /** Register a command (and its aliases). Throws on a name/alias collision. */
  register(spec: CommandSpec): void {
    const names = [spec.name, ...(spec.aliases ?? [])];
    for (const n of names) {
      if (this.#byName.has(n)) {
        throw new Error(`denext: duplicate CLI command name "${n}"`);
      }
      this.#byName.set(n, spec);
    }
    this.#canonical.push(spec);
  }

  /** Look up a command by name or alias. */
  get(name: string): CommandSpec | undefined {
    return this.#byName.get(name);
  }

  /** All registered commands (canonical, in registration order). */
  list(): readonly CommandSpec[] {
    return this.#canonical;
  }

  /** Every dispatchable name (for completions + suggestions). */
  names(): string[] {
    return [...this.#byName.keys()];
  }

  /**
   * Parse a full argv (as in `Deno.args`) into an actionable {@linkcode ParseOutcome}.
   * Resolves the leading verb — the first bare token, skipping the value of a valued
   * {@linkcode GLOBAL_FLAGS} entry (`--cwd <dir>`) — then parses every other token against
   * that command's flag schema merged with {@linkcode GLOBAL_FLAGS}, so a global flag may
   * sit before the verb. `--help`/`-h` and `--version`/`-v` are recognized before and after
   * the verb; a help flag BEFORE the verb never runs it: `denext --help build` is build's
   * help, and a leading token that is not a verb (`denext --help ./app`) is top-level help.
   *
   * @param argv The CLI arguments.
   * @param extraVerbs Names the CLI dispatches outside the registry (the Deno verbs it
   *   forwards), offered as did-you-mean suggestions for an unknown verb.
   * @returns What to do.
   */
  parse(argv: string[], extraVerbs: readonly string[] = []): ParseOutcome {
    const at = verbIndex(argv);
    if (at < 0) return bareOutcome(argv);
    const verb = argv[at];
    const leading = argv.slice(0, at);
    const after = argv.slice(at + 1);
    if (leading.some(isHelpFlag)) return { kind: "help", command: this.get(verb) };
    if (verb === "version" || leading.some(isVersionFlag)) return { kind: "version" };
    if (verb === "help") {
      const topic = verbIndex(after);
      return { kind: "help", command: topic < 0 ? undefined : this.get(after[topic]) };
    }
    const command = this.get(verb);
    if (!command) return unknownVerbOutcome(verb, at, after, [...this.names(), ...extraVerbs]);
    // The command's argv is every token but the verb — leading global flags included.
    return parseCommandArgv(command, [...leading, ...after]);
  }

  /**
   * Render the top-level help (verb table + global flags) for the verbs registered so far,
   * plus `project` — the verbs a project contributes, which the CLI reads from the last
   * discovery's cache rather than importing the project for. A registered verb carrying a
   * non-core {@linkcode CommandSpec.source} (a plugin verb or a config entry) joins them,
   * and a name the registry already has is never repeated.
   *
   * @param version The version to print.
   * @param project The project's own verbs, when any are known.
   * @param denoVerbs The Deno verbs the CLI forwards to its Deno toolchain; any name the
   *   registry or `project` already has is left out (it is not forwarded).
   * @returns The help text.
   */
  formatHelp(
    version: string,
    project: readonly ProjectVerb[] = [],
    denoVerbs: readonly string[] = [],
  ): string {
    const visible = this.#canonical.filter((c) => !c.hidden);
    // Every label and summary passes through `plainText`: a project's verbs (registered by a
    // plugin, or read back from the cache) are its own text, and the terminal is the sink.
    const rows = (specs: CommandSpec[]) =>
      specs.map((c) => ({ label: plainText(label(c)), summary: plainText(c.summary) }));
    const builtIns = rows(visible.filter((c) => !isProjectSourced(c)));
    const own = [
      ...rows(visible.filter(isProjectSourced)),
      ...project.filter((verb) => this.get(verb.name) === undefined)
        .map((verb) => ({ label: plainText(verb.name), summary: plainText(verb.summary) })),
    ];
    const width = Math.max(...[...builtIns, ...own].map((row) => row.label.length)) + 3;
    const table = (list: { label: string; summary: string }[]) =>
      list.map((row) => `${row.label.padEnd(width)}${row.summary}`).join("\n");
    const projectSection = own.length === 0 ? "" : `\n\nProject commands:\n${table(own)}`;
    const claimed = new Set(project.map((verb) => verb.name));
    const deno = denoVerbs.filter((name) => this.get(name) === undefined && !claimed.has(name));
    return `denext ${version} — write it once, ship it everywhere: web, iOS, Android and desktop\n\n` +
      `Usage: denext <command> [options]\n\n` +
      `Commands:\n${table(builtIns)}${projectSection}${denoSection(deno)}\n\n` +
      `Global options:\n${globalFlagsHelp()}\n\n` +
      `Run \`denext <command> --help\` for command-specific options.`;
  }

  /** Render a single command's help (usage + flags + positionals). */
  formatCommandHelp(command: CommandSpec): string {
    const flags = [...(command.flags ?? []), ...GLOBAL_FLAGS];
    return [
      `denext ${command.name} — ${command.summary}`,
      ...section(command.usage ? [command.usage] : []),
      ...section(positionalsHelp(command), "Arguments:"),
      ...section(flagsHelp(flags), "Options:"),
    ].join("\n");
  }
}

/**
 * Help's "Deno commands" section: the forwarded verbs as a wrapped name list (Deno's own
 * `--help` describes each), and how to reach Deno's meaning of a verb denext keeps.
 */
function denoSection(names: readonly string[]): string {
  if (names.length === 0) return "";
  const lines: string[] = [];
  let line = " ";
  for (const name of names) {
    const next = `${line} ${name}`;
    if (next.length > 92 && line.trim() !== "") {
      lines.push(line);
      line = `  ${name}`;
    } else line = next;
  }
  lines.push(line);
  return "\n\nDeno commands (run on denext's Deno toolchain, as `denext deno <command>` would):\n" +
    `${lines.join("\n")}\n` +
    "  `denext <script.ts | URL>` is `deno run`. For Deno's own meaning of a verb denext\n" +
    "  keeps (test, fmt, info, upgrade, desktop, …) run `denext deno <command>`.";
}

/** The left column of a top-level help row (`  denext dev`). */
function label(spec: CommandSpec): string {
  return `  denext ${spec.name}`;
}

/** The global-flag block shared by the top-level help. */
function globalFlagsHelp(): string {
  return GLOBAL_FLAGS
    .map((f) => `  --${f.name}${f.valueName ? " " + f.valueName : ""}`.padEnd(20) + f.help)
    .join("\n");
}

/** A blank-line-separated help section (with an optional heading); nothing when empty. */
function section(lines: string[], heading?: string): string[] {
  if (lines.length === 0) return [];
  return heading ? ["", heading, ...lines] : ["", ...lines];
}

/** One help line per positional argument. */
function positionalsHelp(command: CommandSpec): string[] {
  return (command.positionals ?? []).map((p) =>
    `  ${p.name.padEnd(16)}${p.help}${p.required ? " (required)" : ""}`
  );
}

/** One help line per flag: `--name, -a <value>` padded, then its help text. */
function flagsHelp(flags: readonly FlagSpec[]): string[] {
  return flags.map((f) => {
    // An optional value is written against the name (`--inspect-renderer[=<addr>]`).
    const optional = f.optionalValue ? f.valueName ?? "" : "";
    const valued = !f.optionalValue && f.valueName ? " " + f.valueName : "";
    const label = `  --${f.name}${optional}${f.alias ? ", -" + f.alias : ""}${valued}`;
    return `${label.padEnd(28)}${f.help}`;
  });
}

/** The `--name` of every global flag that takes a value (its next token is not a verb). */
const GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set(
  GLOBAL_FLAGS.filter((f) => f.type !== "boolean").map((f) => `--${f.name}`),
);

/**
 * Index of the first bare token in `argv` — the verb — or -1 when there is none. The
 * separate value of a valued global flag (`--cwd <dir>`) is skipped, not taken as the verb.
 */
export function verbIndex(argv: readonly string[]): number {
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("-")) return i;
    if (GLOBAL_VALUE_FLAGS.has(argv[i])) i++;
  }
  return -1;
}

/** Whether a token asks for help (`--help` / `-h`). */
function isHelpFlag(tok: string): boolean {
  return tok === "--help" || tok === "-h";
}

/** Whether a token asks for the version (`--version` / `-v`). */
function isVersionFlag(tok: string): boolean {
  return tok === "--version" || tok === "-v";
}

/** No verb at all: a bare `--version`/`-v` prints the version; anything else is help. */
function bareOutcome(argv: string[]): ParseOutcome {
  return argv.some(isVersionFlag) ? { kind: "version" } : { kind: "help" };
}

/** A command's flag schema merged with the global flags, indexed by long name and alias. */
interface FlagIndex {
  merged: FlagSpec[];
  byLong: Map<string, FlagSpec>;
  byAlias: Map<string, FlagSpec>;
}

function indexFlags(command: CommandSpec): FlagIndex {
  const merged = [...(command.flags ?? []), ...GLOBAL_FLAGS];
  const byLong = new Map<string, FlagSpec>();
  for (const f of merged) {
    byLong.set(f.name, f);
    for (const alt of f.altNames ?? []) byLong.set(alt, f);
  }
  const byAlias = new Map(
    merged.filter((f) => f.alias).map((f) => [f.alias!, f]),
  );
  return { merged, byLong, byAlias };
}

/** The mutable result of a token walk. */
interface ParsedArgv {
  flags: Record<string, string | number | boolean>;
  positionals: string[];
  passthrough: string[];
}

/**
 * Parse a command's argv against its flag schema. `--help`/`-h` short-circuits to help;
 * an unknown flag is an error (or forwarded for a passthrough command); `--` forwards
 * everything after it — except a leading `--` on a verb that is not passthrough, which is
 * skipped.
 */
function parseCommandArgv(command: CommandSpec, rest: string[]): ParseOutcome {
  const index = indexFlags(command);
  const out: ParsedArgv = { flags: {}, positionals: [], passthrough: [] };
  try {
    const early = walkArgv(command, index, out, rest);
    if (early) return early;
  } catch (err) {
    return {
      kind: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const unusedConfig = unusedConfigError(command, out.flags);
  if (unusedConfig) return { kind: "error", message: unusedConfig };
  // Apply declared defaults for absent flags.
  for (const f of index.merged) {
    if (f.default !== undefined && !(f.name in out.flags)) {
      out.flags[f.name] = f.default;
    }
  }
  return {
    kind: "run",
    command,
    ctx: {
      positionals: out.positionals,
      flags: out.flags,
      global: globalFlagsOf(out.flags),
      rest: out.passthrough,
    },
  };
}

/**
 * The error for a `--config` that `command` would ignore: a first-party verb that does not declare
 * {@linkcode CommandSpec.usesConfig} reads the project's `deno.json` and denext config from the
 * project directory, so a config path given to it would be silently dropped. A plugin's or the
 * project's verb gets it in its context and decides for itself.
 *
 * @param command The verb.
 * @param flags Its parsed flags.
 * @returns The message, or `undefined` when `--config` is absent or used.
 */
function unusedConfigError(
  command: CommandSpec,
  flags: Record<string, string | number | boolean>,
): string | undefined {
  if (flags.config === undefined || command.usesConfig || isProjectSourced(command)) return;
  return `denext ${command.name} does not take --config: it reads the project's deno.json and ` +
    `denext.config.* from the project directory (pass the directory, or --cwd <dir>)`;
}

/** Walk the tokens into `out`; returns an outcome that ends parsing early (help, an error). */
function walkArgv(
  command: CommandSpec,
  index: FlagIndex,
  out: ParsedArgv,
  rest: string[],
): ParseOutcome | undefined {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === "--") {
      // A verb that forwards nothing ignores a LEADING `--`: it is the one a task runner adds
      // (`deno task start -- --port 4000` runs `denext start -- --port 4000`), and what follows
      // is the verb's own flags.
      if (i === 0 && !command.passthrough) continue;
      out.passthrough.push(...afterSeparator(command, rest, i));
      return undefined;
    }
    if (isHelpFlag(tok)) return { kind: "help", command };
    const consumed = parseToken(command, index, out, rest, i);
    if (typeof consumed !== "number") return consumed; // an error outcome
    i += consumed;
  }
  return undefined;
}

/**
 * The tokens a literal `--` at `i` forwards. A forwarding verb keeps the separator: after it Deno
 * hands the rest to the script (`denext test a.test.ts -- --seed 1`), so dropping it would turn
 * them into Deno flags.
 */
function afterSeparator(command: CommandSpec, rest: string[], i: number): string[] {
  return rest.slice(command.passthrough ? i : i + 1);
}

/** One token: a long flag, a short flag, or a bare value. */
function parseToken(
  command: CommandSpec,
  index: FlagIndex,
  out: ParsedArgv,
  rest: string[],
  i: number,
): number | ParseOutcome {
  const tok = rest[i];
  if (tok.startsWith("--")) return parseLongFlag(command, index, out, rest, i);
  if (isShortFlag(tok)) return parseShortFlag(command, index, out, rest, i);
  return parseBare(command, out, tok);
}

/** `-x` (one dash, not a negative number). */
function isShortFlag(tok: string): boolean {
  return tok.length > 1 && tok[0] === "-" && !/^-\d/.test(tok);
}

/**
 * `--name[=value]`. Returns how many extra tokens were consumed (a separate value), or
 * an error outcome for an unknown flag on a non-passthrough command.
 */
function parseLongFlag(
  command: CommandSpec,
  index: FlagIndex,
  out: ParsedArgv,
  rest: string[],
  i: number,
): number | ParseOutcome {
  const tok = rest[i];
  const eq = tok.indexOf("=");
  const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
  const inline = eq >= 0 ? tok.slice(eq + 1) : undefined;
  const spec = index.byLong.get(name);
  if (!spec) return unknownLongFlag(command, index, out, tok, name);
  return storeLongFlag(spec, out, inline, rest[i + 1], name);
}

/** An unknown `--name`: forwarded on a passthrough verb, else an error with a suggestion. */
function unknownLongFlag(
  command: CommandSpec,
  index: FlagIndex,
  out: ParsedArgv,
  tok: string,
  name: string,
): number | ParseOutcome {
  if (command.passthrough) {
    out.passthrough.push(tok);
    return 0;
  }
  const nearFlag = suggest(name, [...index.byLong.keys()]);
  return {
    kind: "error",
    message: `unknown flag "--${name}" for "${command.name}"`,
    suggestion: nearFlag ? `--${nearFlag}` : undefined,
  };
}

/**
 * Store a known `--name[=inline]`, taking `next` as its value when it needs one. A boolean, or an
 * optional-value flag given bare, reads as presence. Returns the extra tokens consumed.
 */
function storeLongFlag(
  spec: FlagSpec,
  out: ParsedArgv,
  inline: string | undefined,
  next: string | undefined,
  name: string,
): number {
  if (spec.type === "boolean" || (spec.optionalValue && inline === undefined)) {
    out.flags[spec.name] = inline === undefined ? true : coerce(spec, inline);
    return 0;
  }
  const val = inline ?? next;
  if (val === undefined) throw new Error(`--${name} needs a value`);
  assignValue(out, spec, val);
  return inline === undefined ? 1 : 0;
}

/** `-a [value]`. Same contract as {@link parseLongFlag}. */
function parseShortFlag(
  command: CommandSpec,
  index: FlagIndex,
  out: ParsedArgv,
  rest: string[],
  i: number,
): number | ParseOutcome {
  const tok = rest[i];
  const alias = tok.slice(1);
  const spec = index.byAlias.get(alias);
  if (!spec) {
    if (command.passthrough) {
      out.passthrough.push(tok);
      return 0;
    }
    return {
      kind: "error",
      message: `unknown flag "-${alias}" for "${command.name}"`,
    };
  }
  if (spec.type === "boolean" || spec.optionalValue) {
    out.flags[spec.name] = true;
    return 0;
  }
  const val = rest[i + 1];
  if (val === undefined) throw new Error(`-${alias} needs a value`);
  assignValue(out, spec, val);
  return 1;
}

/** Store a valued flag: the last value wins, or a {@linkcode FlagSpec.repeatable} one appends. */
function assignValue(out: ParsedArgv, spec: FlagSpec, raw: string): void {
  const value = coerce(spec, raw);
  const prior = out.flags[spec.name];
  out.flags[spec.name] = spec.repeatable && typeof prior === "string" && typeof value === "string"
    ? `${prior},${value}`
    : value;
}

/**
 * A bare token. A forwarding verb (test/lint/fmt/…) keeps positionals in the SAME
 * ordered `rest` stream as unrecognized flags, so `--filter Auth` stays adjacent and in
 * order when forwarded (not split + reordered).
 */
function parseBare(command: CommandSpec, out: ParsedArgv, tok: string): number {
  (command.passthrough ? out.passthrough : out.positionals).push(tok);
  return 0;
}

/** The typed global flags read off the parsed flag record. */
function globalFlagsOf(
  flags: Record<string, string | number | boolean>,
): GlobalFlags {
  return {
    cwd: typeof flags.cwd === "string" ? flags.cwd : undefined,
    config: typeof flags.config === "string" ? flags.config : undefined,
    json: flags.json === true,
    verbose: flags.verbose === true,
    quiet: flags.quiet === true,
  };
}
