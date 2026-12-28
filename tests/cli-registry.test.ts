// Guards the assembled first-party command set: every expected verb is registered,
// and the retired `probe` verb still resolves (as an alias of `doctor`).

import { assert, assertEquals } from "@std/assert";
import { buildRegistry } from "../src/cli/register.ts";

Deno.test("registry exposes every first-party verb", () => {
  const reg = buildRegistry();
  const names = reg.list().map((c) => c.name).sort();
  assertEquals(names, [
    "add",
    "analyze",
    "audit",
    "build",
    "check",
    "codemod",
    "commands",
    "completions",
    "crash-report",
    "create",
    "dashboard",
    "dashboard-logs", // hidden: the stack dashboard's log relay
    "db",
    "db-admin", // hidden: denext ui's Database child
    "deno",
    "deploy",
    "desktop",
    "dev",
    "doctor",
    "domains",
    "drive",
    "env",
    "export",
    "fallow",
    "fastlane",
    "fmt",
    "gen",
    "generate",
    "info",
    "init",
    "job",
    "lint",
    "login",
    "logout",
    "logs",
    "mcp",
    "migrate",
    "migration",
    "mobile",
    "ota",
    "patch",
    "plugin",
    "profile",
    "remove",
    "routes",
    "runtime",
    "skill",
    "stack",
    "start",
    "task",
    "test",
    "ui",
    "update",
    "upgrade",
    "verify",
    "whoami",
  ]);
});

Deno.test("probe resolves to doctor (retired verb kept as alias)", () => {
  const reg = buildRegistry();
  assertEquals(reg.get("probe")?.name, "doctor");
});

Deno.test("module-loading verbs are flagged loadsModules", () => {
  const reg = buildRegistry();
  for (const name of ["dev", "build", "export", "start", "doctor", "analyze", "job"]) {
    assert(reg.get(name)?.loadsModules, `${name} should load modules`);
  }
  // Toolchain + scaffold verbs must NOT trigger the module/env re-exec gate. `commands` is
  // deliberately among them: it DOES import denext.config.ts (through loadPluginCommands), but
  // a listing verb must never build the app's CSS or re-exec — the config load is budgeted and
  // degrades to a notice, exactly as `completions` has always done.
  for (const name of ["test", "lint", "fmt", "create", "migrate", "ui", "commands", "fallow"]) {
    assert(!reg.get(name)?.loadsModules, `${name} should not load modules`);
  }
});
