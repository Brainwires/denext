// The command that upgrades the `denext` the user is running, for messages that need a newer
// denext. `denext upgrade` moves a project's pins and never the command itself, and each install
// (install.sh / install.ps1, Homebrew, Scoop, winget, Nix, `deno install` from JSR) upgrades its own
// way.

/** What decides the install's upgrade command; defaults to the running process. */
export interface CliInstall {
  /** True for the `deno compile`d binary, false for a JSR / checkout run through Deno. */
  readonly standalone: boolean;
  /** The running executable (`Deno.execPath()`). */
  readonly execPath: string;
  /** `Deno.build.os`. */
  readonly os: string;
}

function currentInstall(): CliInstall {
  let execPath = "";
  try {
    execPath = Deno.execPath();
  } catch {
    // No --allow-read on the executable: fall back to the installer's command.
  }
  return {
    standalone: (Deno.build as { standalone?: boolean }).standalone === true,
    execPath,
    os: Deno.build.os,
  };
}

/** The shell command that upgrades this install of the `denext` command. */
export function cliUpgradeCommand(install: CliInstall = currentInstall()): string {
  if (!install.standalone) return "deno install -A -g -f -n denext jsr:@denext/denext/cli";
  const path = install.execPath.replaceAll("\\", "/").toLowerCase();
  if (path.includes("/cellar/") || path.includes("/homebrew/")) return "brew upgrade denext";
  if (path.includes("/scoop/")) return "scoop update denext";
  if (path.includes("/winget/")) return "winget upgrade Brainwires.denext";
  // A Nix store path is read-only and owned by the profile (or the flake / channel) that put it there.
  if (path.startsWith("/nix/store/")) return "nix profile upgrade denext";
  return install.os === "windows"
    ? "irm https://denext.dev/install.ps1 | iex"
    : "curl -fsSL https://denext.dev/install.sh | sh";
}

/** The fix for "needs a newer denext": the command's own upgrade, then a project's pins. */
export function newerDenextFix(install?: CliInstall): string {
  return `upgrade the denext command (\`${cliUpgradeCommand(install)}\`), ` +
    `and a project's pins with "denext upgrade"`;
}
