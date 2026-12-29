// What the packaged-app CI tests (desktop-relocation-smoke.ts, desktop-sidecar-smoke.ts) share: a
// copy of this checkout for a scratch app's import map, packaging it with the scaffolded script on
// denext's pinned runtime, finding the executable, and reporting.

import { copy } from "@std/fs";
import { fromFileUrl, join, relative, resolve, toFileUrl } from "@std/path";
import { desktopLaunchExecutable } from "../../src/build/desktop-launch.ts";
import { workspaceImportsSync } from "../../src/build/workspace-imports.ts";

/** This checkout. */
export const ROOT = resolve(import.meta.dirname!, "..", "..");

/** The Linux bundle directory's suffix per architecture (`dist/<name>-<label>`). */
const LINUX_LABELS: Record<string, string> = { x86_64: "x64", aarch64: "arm64" };

/** Exit 2 unless this is macOS or Linux. */
export function requireMacOrLinux(script: string): void {
  if (Deno.build.os !== "darwin" && Deno.build.os !== "linux") {
    console.error(`${script}: macOS / Linux only`);
    Deno.exit(2);
  }
}

/** Run a command in `cwd`, streaming its output; throw on a non-zero exit. */
export async function run(cmd: string[], cwd: string): Promise<void> {
  const { code } = await new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    cwd,
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (code !== 0) throw new Error(`${cmd.join(" ")} exited with ${code}`);
}

/** Workspace packages imported by `mod.ts` / `src/` when relocated into a scratch checkout. */
const PACKAGES_TO_COPY = [
  "runtime",
  "virtual",
  "mobile",
  "react-native",
  "expo",
  "desktop",
] as const;

/** Copy this checkout's `mod.ts`, `src/`, and core workspace packages to `dest`. */
export async function copyDenext(dest: string): Promise<void> {
  await Deno.mkdir(dest, { recursive: true });
  await copy(join(ROOT, "mod.ts"), join(dest, "mod.ts"));
  await copy(join(ROOT, "src"), join(dest, "src"));
  for (const pkg of PACKAGES_TO_COPY) {
    await copy(join(ROOT, "packages", pkg), join(dest, "packages", pkg));
  }
}

/** Rewrite one local `file://` or `./` import target into `denext`. */
function rewriteImportTarget(value: string, denext: string): string {
  if (value.startsWith("file://")) {
    return toFileUrl(join(denext, relative(ROOT, fromFileUrl(value)))).href;
  }
  return value.startsWith("./") ? toFileUrl(join(denext, value)).href : value;
}

/**
 * This checkout's import map with its local targets pointing into `denext` (absolute `file:`
 * URLs), including workspace `@denext/*` subpaths and `denext/desktop`; plus the compiler options.
 */
export async function denextDenoJson(denext: string): Promise<{
  compilerOptions: unknown;
  imports: Record<string, string>;
}> {
  const rootConfig = join(ROOT, "deno.json");
  const root = JSON.parse(await Deno.readTextFile(rootConfig));
  const raw = {
    ...workspaceImportsSync(rootConfig).imports,
    ...(root.imports as Record<string, string>),
  };
  const imports: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    imports[key] = rewriteImportTarget(value, denext);
  }
  imports["denext/desktop"] = toFileUrl(join(denext, "src", "build", "desktop.ts")).href;
  return { compilerOptions: root.compilerOptions, imports };
}

/**
 * Package the app in `app` with `denext desktop package` (the scaffolded script for this OS,
 * regenerated from the current template; no export) and return the executable to launch.
 */
export async function packageApp(app: string, appName: string): Promise<string> {
  const cli = join(ROOT, "cli.ts");
  const config = join(ROOT, "deno.json");
  await run(
    [
      Deno.execPath(),
      "run",
      "-A",
      `--config=${config}`,
      cli,
      "desktop",
      "package",
      "--regenerate-scripts",
      ".",
    ],
    app,
  );
  // Through the verb, as an app packages: it picks the script's npm mode for the project.
  await run(
    [
      Deno.execPath(),
      "run",
      "-A",
      `--config=${config}`,
      cli,
      "desktop",
      "package",
      ".",
      "--",
      "--no-export",
    ],
    app,
  );
  // Linux: the bundle directory `dist/<name>-<label>` holds a launcher of the same name.
  const os = Deno.build.os as "darwin" | "linux";
  const bundle = os === "darwin"
    ? join(app, "dist", `${appName}.app`)
    : join(app, "dist", `${appName}-${LINUX_LABELS[Deno.build.arch]}`);
  return await desktopLaunchExecutable(os, bundle);
}

/** Print the problems and exit 1, or print `ok`. */
export function report(name: string, problems: readonly string[], ok: string): void {
  if (problems.length > 0) {
    console.error(`\n✗ ${name}:\n  - ${problems.join("\n  - ")}`);
    Deno.exit(1);
  }
  console.log(`\n✓ ${name}: ${ok}`);
}
