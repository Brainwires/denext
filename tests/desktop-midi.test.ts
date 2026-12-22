// `denext desktop add midi [--sysex]` and `--allow-midi` permission baking:
// 1. Config validation (`desktop.capabilities.midi: boolean | { sysex?: boolean }`)
// 2. Catalog entry (`DESKTOP_CAPABILITIES.midi`), `DESKTOP_ADD_CAPABILITY_KEYS`, `--list`
// 3. `addDesktopCapabilities` and `desktopAdd` CLI (`--sysex`, `--dry-run`, idempotency, upgrades,
//    misplaced `--sysex` refusal)
// 4. `--allow-midi` / `--allow-midi=devices,sysex` emission across `desktopPermissionFlags`,
//    `desktopBuildFlags`, `desktopPackageFlags` (`scripts/package-macos.ts`),
//    `desktopBundleCommand` (`scripts/package-linux.ts`, `scripts/package-windows.ts`), and
//    `desktopLaunchBuildPlan` (`denext desktop run` / `dev`).

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join, toFileUrl } from "@std/path";
import {
  addDesktopCapabilities,
  DESKTOP_CAPABILITIES,
  desktopBuildFlags,
  desktopPackageFlags,
  desktopPermissionContext,
  desktopPermissionFlags,
  formatDesktopAddReport,
  formatDesktopCapabilityTable,
} from "../src/build/desktop-capabilities.ts";
import { desktopLaunchBuildPlan } from "../src/build/desktop-launch.ts";
import { desktopBundleCommand } from "../src/build/desktop-package-script.ts";
import { readConfigModel } from "../src/build/config-edit.ts";
import { CommandRegistry } from "../src/cli/command.ts";
import { desktopAdd } from "../src/cli/commands/desktop-add.ts";
import { desktopMeta } from "../src/cli/commands/meta/desktop.ts";
import { DESKTOP_ADD_CAPABILITY_KEYS } from "../src/desktop/config-types.ts";
import type { DenextConfig } from "../src/server/config.ts";
import { validateDenextConfig } from "../src/server/config-validate.ts";
import { makeTempDirUntilExit } from "./helpers/temp.ts";

const validate = (config: unknown) => validateDenextConfig(config as DenextConfig);

function project(config?: string): string {
  const dir = makeTempDirUntilExit("denext-desktop-midi-");
  if (config !== undefined) Deno.writeTextFileSync(join(dir, "denext.config.ts"), config);
  return dir;
}

async function midiValueIn(dir: string): Promise<unknown> {
  const model = await readConfigModel(await Deno.readTextFile(join(dir, "denext.config.ts")));
  const desktop = model.keys.desktop?.value as { capabilities?: { midi?: unknown } } | undefined;
  return desktop?.capabilities?.midi;
}

Deno.test("config validation: desktop.capabilities.midi accepts boolean or { sysex?: boolean }", () => {
  for (const midi of [undefined, false, true, {}, { sysex: false }, { sysex: true }]) {
    validate({ desktop: { capabilities: { ...(midi === undefined ? {} : { midi }) } } });
  }
  for (const bad of ["yes", 1, null, []]) {
    assertThrows(
      () => validate({ desktop: { capabilities: { midi: bad } } }),
      Error,
      "desktop.capabilities.midi",
    );
  }
  assertThrows(
    () => validate({ desktop: { capabilities: { midi: { sysex: "yes" } } } }),
    Error,
    "desktop.capabilities.midi.sysex",
  );
  assertThrows(
    () => validate({ desktop: { capabilities: { midi: { devices: true } } } }),
    Error,
    "desktop.capabilities.midi.devices",
  );
});

Deno.test("catalog: midi is registered with scoped trust and listed in config-types", () => {
  assert(Object.hasOwn(DESKTOP_CAPABILITIES, "midi"));
  const entry = DESKTOP_CAPABILITIES.midi;
  assertEquals(entry.key, "midi");
  assertEquals(entry.value, true);
  assertEquals(entry.trust, "scoped");
  assert((DESKTOP_ADD_CAPABILITY_KEYS as readonly string[]).includes("midi"));
  assertStringIncludes(formatDesktopCapabilityTable(), "midi");
  for (const os of ["darwin", "windows", "linux"] as const) {
    assertEquals(desktopPermissionFlags(["midi"], os), ["--allow-midi"]);
    assertEquals(
      desktopPermissionFlags(
        ["midi"],
        os,
        desktopPermissionContext({ desktop: { capabilities: { midi: { sysex: true } } } }),
      ),
      ["--allow-midi=devices,sysex"],
    );
  }
});

Deno.test("desktop add midi: writes midi: true, keeps existing customisation, supports --dry-run", async () => {
  const dir = project("export default {};\n");
  const dry = await addDesktopCapabilities({ capabilities: ["midi"], dir, dryRun: true });
  assertEquals(dry.added, ["midi"]);
  assertEquals(dry.trust, "scoped");
  assertEquals(dry.permissions, {
    darwin: ["--allow-midi"],
    windows: ["--allow-midi"],
    linux: ["--allow-midi"],
  });
  assertEquals(await Deno.readTextFile(join(dir, "denext.config.ts")), "export default {};\n");
  assertStringIncludes(formatDesktopAddReport(dry, true), "--allow-midi");

  const report = await addDesktopCapabilities({ capabilities: ["midi"], dir });
  assertEquals(report.added, ["midi"]);
  assertEquals(await midiValueIn(dir), true);

  // Idempotent on repeat.
  const again = await addDesktopCapabilities({ capabilities: ["midi"], dir });
  assertEquals(again.added, []);
  assertEquals(again.kept, ["midi"]);
  assertEquals(again.diff, "");
});

Deno.test("desktop add midi --sysex: writes { sysex: true }, upgrades existing entries, rejects without midi", async () => {
  const fresh = project("export default {};\n");
  const report = await addDesktopCapabilities({
    capabilities: ["midi"],
    dir: fresh,
    midiSysex: true,
  });
  assertEquals(report.added, ["midi"]);
  assertEquals(await midiValueIn(fresh), { sysex: true });
  assertEquals(report.permissions, {
    darwin: ["--allow-midi=devices,sysex"],
    windows: ["--allow-midi=devices,sysex"],
    linux: ["--allow-midi=devices,sysex"],
  });
  assertStringIncludes(formatDesktopAddReport(report, false), "--allow-midi=devices,sysex");

  // Re-running without --sysex preserves `{ sysex: true }` (never downgrades).
  const kept = await addDesktopCapabilities({ capabilities: ["midi"], dir: fresh });
  assertEquals(kept.kept, ["midi"]);
  assertEquals(kept.diff, "");
  assertEquals(await midiValueIn(fresh), { sysex: true });
  assertEquals(kept.permissions.darwin, ["--allow-midi=devices,sysex"]);

  // Re-running with --sysex when already `{ sysex: true }` is a no-op.
  const same = await addDesktopCapabilities({
    capabilities: ["midi"],
    dir: fresh,
    midiSysex: true,
  });
  assertEquals(same.kept, ["midi"]);
  assertEquals(same.diff, "");

  // Upgrading `midi: true` -> `{ sysex: true }`.
  const fromTrue = project("export default { desktop: { capabilities: { midi: true } } };\n");
  const upgraded = await addDesktopCapabilities({
    capabilities: ["midi"],
    dir: fromTrue,
    midiSysex: true,
  });
  assertEquals(upgraded.kept, ["midi"]);
  assert(upgraded.diff.length > 0);
  assertEquals(await midiValueIn(fromTrue), { sysex: true });

  // Upgrading `midi: { sysex: false }` -> `{ sysex: true }`.
  const fromObj = project(
    "export default { desktop: { capabilities: { midi: { sysex: false } } } };\n",
  );
  await addDesktopCapabilities({ capabilities: ["midi"], dir: fromObj, midiSysex: true });
  assertEquals(await midiValueIn(fromObj), { sysex: true });

  // Upgrading `midi: false` counts as enabling it.
  const fromFalse = project("export default { desktop: { capabilities: { midi: false } } };\n");
  const enabled = await addDesktopCapabilities({
    capabilities: ["midi"],
    dir: fromFalse,
    midiSysex: true,
  });
  assertEquals(enabled.added, ["midi"]);
  assertEquals(await midiValueIn(fromFalse), { sysex: true });

  // `--sysex` without `midi` is refused without touching the config.
  const other = project("export default {};\n");
  await assertRejects(
    () => addDesktopCapabilities({ capabilities: ["fs"], dir: other, midiSysex: true }),
    Error,
    "--sysex applies to the midi capability",
  );
  assertEquals(await Deno.readTextFile(join(other, "denext.config.ts")), "export default {};\n");
});

Deno.test("CLI: denext desktop add midi [--sysex] parses flags and updates denext.config.ts", async () => {
  const reg = new CommandRegistry();
  reg.register({ ...desktopMeta, run: () => {} });

  const dirBasic = project("export default {};\n");
  const parsedBasic = reg.parse(["desktop", "add", "midi"]);
  assert(parsedBasic.kind === "run");
  const log = console.log;
  console.log = () => {};
  try {
    await desktopAdd(parsedBasic.ctx, dirBasic);
  } finally {
    console.log = log;
  }
  assertEquals(await midiValueIn(dirBasic), true);

  const dirSysex = project("export default {};\n");
  const parsedSysex = reg.parse(["desktop", "add", "midi", "--sysex"]);
  assert(parsedSysex.kind === "run");
  console.log = () => {};
  try {
    await desktopAdd(parsedSysex.ctx, dirSysex);
  } finally {
    console.log = log;
  }
  assertEquals(await midiValueIn(dirSysex), { sysex: true });
});

Deno.test("desktopBuildFlags: emits --allow-midi or --allow-midi=devices,sysex across OSes and modes", () => {
  for (const os of ["darwin", "windows", "linux"] as const) {
    // Disabled / absent: no --allow-midi flag.
    for (const midi of [undefined, false]) {
      const flags = desktopBuildFlags(
        { desktop: { capabilities: { ...(midi === undefined ? {} : { midi }) } } },
        os,
      );
      assertFalse(flags.some((f) => f.startsWith("--allow-midi")), `${os}: ${flags.join(" ")}`);
    }

    // `true`, `{}`, `{ sysex: false }`: bare `--allow-midi` (devices only).
    for (const midi of [true, {}, { sysex: false }]) {
      const flags = desktopBuildFlags({ desktop: { capabilities: { midi } } }, os);
      assert(flags.includes("--allow-midi"), `${os}: ${flags.join(" ")}`);
      assertFalse(flags.includes("--allow-midi=devices,sysex"), `${os}: ${flags.join(" ")}`);
    }

    // `{ sysex: true }`: `--allow-midi=devices,sysex`.
    const sysexFlags = desktopBuildFlags(
      { desktop: { capabilities: { midi: { sysex: true } } } },
      os,
      { netSplit: true },
    );
    assert(sysexFlags.includes("--allow-midi=devices,sysex"), `${os}: ${sysexFlags.join(" ")}`);
    assertFalse(sysexFlags.includes("--allow-midi"), `${os}: ${sysexFlags.join(" ")}`);
  }

  // Works under `desktop.permissions: "strict"`.
  const strictFlags = desktopBuildFlags(
    {
      desktop: {
        app: { identifier: "com.example.synth" },
        permissions: "strict",
        capabilities: { midi: { sysex: true } },
      },
    },
    "darwin",
    { netSplit: true, dataScope: true },
  );
  assert(strictFlags.includes("--allow-midi=devices,sysex"), strictFlags.join(" "));
  assert(strictFlags.some((f) => f.startsWith("--allow-read=")), strictFlags.join(" "));

  // Invalid `midi` in an unvalidated config fails loudly rather than silently mis-baking.
  assertThrows(
    () => desktopBuildFlags({ desktop: { capabilities: { midi: { sysex: "yes" } } } }, "darwin"),
    Error,
    "desktop.capabilities.midi.sysex",
  );
  assertThrows(
    () => desktopBuildFlags({ desktop: { capabilities: { midi: { foo: true } } } }, "linux"),
    Error,
    "desktop.capabilities.midi.foo",
  );
});

Deno.test("package scripts + desktop run/dev: bake --allow-midi and --allow-midi=devices,sysex", async () => {
  for (
    const [label, midiLiteral, expectedFlag] of [
      ["devices", "true", "--allow-midi"],
      ["sysex", "{ sysex: true }", "--allow-midi=devices,sysex"],
    ] as const
  ) {
    const dir = makeTempDirUntilExit(`denext-midi-pkg-${label}-`);
    const scratch = makeTempDirUntilExit(`denext-midi-scratch-${label}-`);
    await Deno.writeTextFile(join(dir, "deno.json"), "{}");
    await Deno.writeTextFile(join(dir, "desktop.ts"), "");
    await Deno.writeTextFile(
      join(dir, "denext.config.ts"),
      `export default {\n  desktop: {\n    app: { name: "MidiApp" },\n    capabilities: { midi: ${midiLiteral} },\n  },\n};\n`,
    );
    const config = (await import(toFileUrl(join(dir, "denext.config.ts")).href)).default;

    // `scripts/package-macos.ts` uses `desktopPackageFlags(import.meta.url, "darwin")`.
    const macFlags = await desktopPackageFlags(
      toFileUrl(join(dir, "scripts", "package-macos.ts")).href,
      "darwin",
    );
    assert(macFlags.includes(expectedFlag), `macos (${label}): ${macFlags.join(" ")}`);

    // `scripts/package-linux.ts` and `scripts/package-windows.ts` use `desktopBundleCommand`.
    for (
      const [os, target] of [
        ["linux", "x86_64-unknown-linux-gnu"],
        ["windows", "x86_64-pc-windows-msvc"],
      ] as const
    ) {
      const cmd = await desktopBundleCommand(
        toFileUrl(join(dir, "scripts", `package-${os}.ts`)).href,
        os,
        { target, out: `dist/midi-${os}`, icons: [] },
      );
      assert(cmd.includes(expectedFlag), `${os} bundle (${label}): ${cmd.join(" ")}`);
    }

    // `denext desktop run` and `denext desktop dev` use `desktopLaunchBuildPlan`.
    for (const dev of [false, true]) {
      const plan = await desktopLaunchBuildPlan({
        projectDir: dir,
        config,
        os: "darwin",
        denoFlags: [],
        entry: dev ? ".denext/desktop-dev-entry.ts" : "desktop.ts",
        appEntry: "desktop.ts",
        dev,
        scratch,
      });
      assert(
        plan.args.includes(expectedFlag),
        `desktop ${dev ? "dev" : "run"} (${label}): ${plan.args.join(" ")}`,
      );
    }
  }
});
