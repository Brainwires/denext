// Tests for Track 3 Deliverable 4: Installable `skills/denext/SKILL.md` + `denext skill` command.

import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { RECONCILER_ERROR_CATALOG } from "../src/client/fiber/error-texts.ts";
import {
  AGENT_SKILL_PATHS,
  installSkill,
  readSkillMarkdown,
  resolveSkillDestinations,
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
