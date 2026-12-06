import { assertEquals, assertStringIncludes } from "@std/assert";
import { cliUpgradeCommand, newerDenextFix } from "../src/build/cli-upgrade-hint.ts";

const binary = (execPath: string, os = "darwin") => ({ standalone: true, execPath, os });

Deno.test("cliUpgradeCommand: each install upgrades its own way", () => {
  assertEquals(
    cliUpgradeCommand(binary("/Users/a/.denext/bin/denext")),
    "curl -fsSL https://denext.dev/install.sh | sh",
  );
  assertEquals(
    cliUpgradeCommand(binary("C:\\Users\\a\\.denext\\bin\\denext.exe", "windows")),
    "irm https://denext.dev/install.ps1 | iex",
  );
  assertEquals(
    cliUpgradeCommand(binary("/opt/homebrew/Cellar/denext/4.24.0/bin/denext")),
    "brew upgrade denext",
  );
  assertEquals(
    cliUpgradeCommand(binary("C:\\Users\\a\\scoop\\apps\\denext\\current\\denext.exe", "windows")),
    "scoop update denext",
  );
  assertEquals(
    cliUpgradeCommand(
      binary("C:\\Users\\a\\AppData\\Local\\Microsoft\\WinGet\\Packages\\x\\denext.exe", "windows"),
    ),
    "winget upgrade Brainwires.denext",
  );
  assertEquals(
    cliUpgradeCommand(binary("/nix/store/abc123-denext-4.25.1/bin/.denext-wrapped", "linux")),
    "nix profile upgrade denext",
  );
  // A JSR install runs through Deno; `deno install` needs -f to replace the launcher.
  assertEquals(
    cliUpgradeCommand({ standalone: false, execPath: "/opt/homebrew/bin/deno", os: "darwin" }),
    "deno install -A -g -f -n denext jsr:@denext/denext/cli",
  );
});

Deno.test("newerDenextFix names the command's upgrade and the project's", () => {
  const fix = newerDenextFix(binary("/Users/a/.denext/bin/denext"));
  assertStringIncludes(fix, "`curl -fsSL https://denext.dev/install.sh | sh`");
  assertStringIncludes(fix, '"denext upgrade"');
});
