// Tests for Track 3 Deliverable 4: Installable `skills/denext/SKILL.md` + `denext skill` command.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join, resolve } from "@std/path";
import { RECONCILER_ERROR_CATALOG } from "../src/client/fiber/error-texts.ts";
import type { CommandContext } from "../src/cli/command.ts";
import {
  AGENT_SKILL_PATHS,
  installSkill,
  readSkillMarkdown,
  resolveSkillDestinations,
  runSkillCommand,
  skillCommand,
  type SkillCommandDeps,
} from "../src/cli/commands/skill.ts";
import { buildRegistry } from "../src/cli/register.ts";

Deno.test("skills/denext/SKILL.md has valid Agent Skills frontmatter and covers core rules + CLI workflows", async () => {
  const md = await readSkillMarkdown();
  assert(md.startsWith("---\n"), "SKILL.md must begin with YAML frontmatter");
  const end = md.indexOf("\n---\n", 4);
  assert(end > 4, "SKILL.md frontmatter must be closed with ---");
  const fm = md.slice(4, end);
  assertStringIncludes(fm, "name: denext");
  assert(/description:\s*.{20,}/.test(fm), "frontmatter must have a substantive description");

  // Core rules & workflows
  assertStringIncludes(md, 'from "denext"');
  assertStringIncludes(md, "deno.json");
  assertStringIncludes(md, '"use client"');
  assertStringIncludes(md, "denext mcp");
  assertStringIncludes(md, "denext drive");
  assertStringIncludes(md, "denext verify");
  assertStringIncludes(md, "denext test");
  assertStringIncludes(md, "denext doctor");
});

Deno.test("skills/denext/SKILL.md documents #errors anchor and every DENEXT_* runtime error code", async () => {
  const md = await readSkillMarkdown();
  assert(
    md.includes('<a id="errors"></a>') || /^##\s+Errors\b/m.test(md),
    "SKILL.md must expose the #errors anchor",
  );
  for (const entry of Object.values(RECONCILER_ERROR_CATALOG)) {
    assertStringIncludes(md, entry.name, `SKILL.md missing ${entry.name}`);
  }
});

Deno.test("denext skill install writes SKILL.md into agent directories and respects --force", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-skill-install-" });
  try {
    // Default agent ("agents") -> .agents/skills/denext/SKILL.md
    const first = await installSkill({ baseDir: dir });
    const defaultDest = join(dir, AGENT_SKILL_PATHS.agents);
    assertEquals(first.written, [defaultDest]);
    assertEquals(first.skipped, []);
    const installed = await Deno.readTextFile(defaultDest);
    assertEquals(installed, await readSkillMarkdown());

    // Second install without --force skips existing file
    const second = await installSkill({ baseDir: dir });
    assertEquals(second.written, []);
    assertEquals(second.skipped, [defaultDest]);

    // With --force overwrites
    const forced = await installSkill({ baseDir: dir, force: true });
    assertEquals(forced.written, [defaultDest]);

    // --agent claude,cursor installs both
    const multi = await installSkill({ baseDir: dir, agent: "claude,cursor" });
    assertEquals(
      multi.written.sort(),
      [
        join(dir, AGENT_SKILL_PATHS.claude),
        join(dir, AGENT_SKILL_PATHS.cursor),
      ].sort(),
    );

    // --dir custom path
    const customDir = join(dir, "custom-skills");
    const custom = await installSkill({ baseDir: dir, dir: customDir });
    assertEquals(custom.written, [join(customDir, "SKILL.md")]);

    // Unknown --agent throws
    assertThrows(() => resolveSkillDestinations({ baseDir: dir, agent: "unknown-agent" }));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("resolveSkillDestinations handles explicit SKILL.md, skills dirs, --agent all, and defaults", () => {
  const dir = resolve("/tmp/denext-skill-dest");
  assertEquals(
    resolveSkillDestinations({ baseDir: dir, dir: "nested/SKILL.md" }),
    [join(dir, "nested", "SKILL.md")],
  );
  assertEquals(
    resolveSkillDestinations({ baseDir: dir, dir: "my/skills" }),
    [join(dir, "my", "skills", "denext", "SKILL.md")],
  );
  assertEquals(
    resolveSkillDestinations({ baseDir: dir, dir: "win\\skills" }),
    [join(resolve(dir, "win\\skills"), "denext", "SKILL.md")],
  );
  assertEquals(
    resolveSkillDestinations({ baseDir: dir, agent: "all" }).sort(),
    Object.values(AGENT_SKILL_PATHS).map((p) => join(dir, p)).sort(),
  );
  assertEquals(
    resolveSkillDestinations({ baseDir: dir, agent: " , " }),
    [join(dir, AGENT_SKILL_PATHS.agents)],
  );
  assertEquals(resolveSkillDestinations(), [join(resolve("."), AGENT_SKILL_PATHS.agents)]);
});

Deno.test("skill command is registered cleanly in buildRegistry()", () => {
  const reg = buildRegistry();
  const parsed = reg.parse(["skill", "install", "--agent", "claude", "--force"]);
  assertEquals(parsed.kind, "run");
  if (parsed.kind === "run") {
    assertEquals(parsed.command.name, "skill");
    assertEquals(parsed.ctx.positionals, ["install"]);
    assertEquals(parsed.ctx.flags.agent, "claude");
    assertEquals(parsed.ctx.flags.force, true);
  }
});

function makeSkillCtx(
  positionals: string[],
  flags: Record<string, string | number | boolean> = {},
  global: Partial<CommandContext["global"]> = {},
): CommandContext {
  return {
    positionals,
    flags,
    global: { json: false, verbose: false, quiet: false, ...global },
    rest: [],
  };
}

class SkillExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

Deno.test("skillCommand.run prints canonical SKILL.md with default deps", async () => {
  const printed: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => printed.push(args.map(String).join(" "));
  try {
    await skillCommand.run(makeSkillCtx(["print"]));
  } finally {
    console.log = origLog;
  }
  assertStringIncludes(printed.join("\n"), "name: denext");
});

Deno.test("runSkillCommand handles install (text + JSON) and rejects unknown actions", async () => {
  const logs: string[] = [];
  const errors: string[] = [];
  const deps: SkillCommandDeps = {
    log: (line) => logs.push(line),
    error: (line) => errors.push(line),
    exit: (code) => {
      throw new SkillExitSignal(code);
    },
  };

  const dir = await Deno.makeTempDir({ prefix: "denext-skill-cmd-" });
  try {
    await runSkillCommand(makeSkillCtx(["install"], {}, { cwd: dir }), deps);
    assert(logs.some((line) => line.includes("+ installed") && line.includes("SKILL.md")));

    logs.length = 0;
    await runSkillCommand(makeSkillCtx(["install"], {}, { cwd: dir }), deps);
    assert(logs.some((line) => line.includes("exists (use --force to overwrite)")));

    logs.length = 0;
    const outDir = join(dir, "explicit-out");
    await runSkillCommand(
      makeSkillCtx(["install"], { dir: outDir, agent: "claude", force: true }, { json: true }),
      deps,
    );
    const jsonResult = JSON.parse(logs[0]);
    assertEquals(jsonResult.written, [join(outDir, "SKILL.md")]);
    assertEquals(jsonResult.skipped, []);

    for (const [pos, token] of [[["bogus"], '"bogus"'], [[], '""']] as const) {
      errors.length = 0;
      const err = await assertRejects(
        () => runSkillCommand(makeSkillCtx([...pos]), deps),
        SkillExitSignal,
      );
      assertEquals(err.code, 1);
      assertStringIncludes(errors[0], `unknown action ${token}`);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
