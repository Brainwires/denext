// `denext upgrade` (src/build/upgrade.ts + src/cli/commands/upgrade.ts): every first-party pin
// moves together, to the newest denext every pinned package has a compatible version for —
// against injected registry lookups, so nothing here touches the network.

import { assert, assertEquals, assertFalse } from "@std/assert";
import { dirname, join } from "@std/path";
import {
  applyUpgrade,
  compareVersions,
  findPins,
  jsrLookups,
  planUpgrade,
  satisfies,
  type UpgradeLookups,
} from "../src/build/upgrade.ts";
import {
  denoDirExcludeUpdate,
  retiredConfigUpdate,
  runtimePinNotice,
  runUpgrade,
} from "../src/cli/commands/upgrade.ts";
import type { RuntimeChannelRelease } from "../src/build/runtime-channel.ts";
import type { CommandContext } from "../src/cli/command.ts";
import CATALOG from "../src/plugin/catalog.json" with { type: "json" };
import { renderMarkedTemplate } from "../src/build/native-template-marker.ts";
import { AUTH_SESSION_TEMPLATE_VERSION } from "../src/build/auth-session-native-templates.ts";

/** A fake registry: versions per package, and the denext range each version declares. */
function registry(
  packages: Record<string, Record<string, string | null>>,
): UpgradeLookups & { rangeCalls: string[] } {
  const rangeCalls: string[] = [];
  return {
    rangeCalls,
    versions: (name) => {
      const versions = Object.keys(packages[name] ?? {});
      return Promise.resolve(versions.length ? { latest: versions.at(-1)!, versions } : null);
    },
    denextRange: (name, version) => {
      rangeCalls.push(`${name}@${version}`);
      const range = packages[name]?.[version];
      return Promise.resolve(range === undefined ? undefined : range);
    },
  };
}

const CONFIG = `{
  // pinned by denext create
  "tasks": {
    "dev": "deno run -A jsr:@denext/denext@^3.0.0/cli dev .",
    "start": "deno run -A jsr:@denext/denext@3.0.0/cli start ."
  },
  "imports": {
    "denext": "jsr:@denext/denext@^3.0.0",
    "denext/server": "jsr:@denext/denext@^3.0.0/server",
    "@denext/myplug": "jsr:@denext/myplug@~0.2.0",
    "@std/assert": "jsr:@std/assert@^1"
  }
}
`;

Deno.test("semver: precedence and the ranges denext packages use", () => {
  assert(compareVersions("3.2.0", "3.10.0") < 0);
  assert(compareVersions("3.2.0-rc.2", "3.2.0-rc.10") < 0);
  assert(compareVersions("3.2.0-rc.9", "3.2.0") < 0);
  assertEquals(compareVersions("1.0.0", "1.0.0"), 0);
  assert(satisfies("3.4.1", "^3.2.0"));
  assertFalse(satisfies("4.0.0", "^3.2.0"));
  assertFalse(satisfies("3.1.9", "^3.2.0"));
  assert(satisfies("0.4.7", "^0.4.0"));
  assertFalse(satisfies("0.5.0", "^0.4.0"));
  assert(satisfies("3.2.9", "~3.2.0"));
  assertFalse(satisfies("3.3.0", "~3.2.0"));
  assert(satisfies("3.2.0", "3.2.0"));
  assertFalse(satisfies("3.2.1", "3.2.0"));
  assert(satisfies("9.0.0", ">=3.2.0"));
  assertFalse(satisfies("3.3.0-rc.1", "^3.2.0"), "a prerelease needs a prerelease range");
  assert(satisfies("3.3.0-rc.2", "^3.3.0-rc.1"));
  assertFalse(satisfies("3.2.0", "nonsense"));
});

Deno.test("findPins: each @denext package once, at its newest pinned version, denext first", () => {
  assertEquals(findPins(CONFIG), [
    { name: "@denext/denext", version: "3.0.0" },
    { name: "@denext/myplug", version: "0.2.0" },
  ]);
  assertEquals(findPins('{"imports":{"denext":"jsr:@denext/denext/cli"}}'), []);
});

Deno.test("applyUpgrade rewrites every specifier, keeping its operator and the file around it", () => {
  const out = applyUpgrade(CONFIG, [
    { name: "@denext/denext", from: "3.0.0", to: "3.2.0" },
    { name: "@denext/myplug", from: "0.2.0", to: "0.3.1" },
  ]);
  assertEquals(
    out,
    CONFIG.replaceAll("@^3.0.0", "@^3.2.0").replace("@3.0.0/cli", "@3.2.0/cli")
      .replace("myplug@~0.2.0", "myplug@~0.3.1"),
  );
  assert(out.includes("// pinned by denext create"), "comments survive");
  assert(out.includes("jsr:@std/assert@^1"), "a third-party pin is untouched");
});

Deno.test("plan: the newest denext every pinned package supports; nothing moves backwards", async () => {
  const lookups = registry({
    "@denext/denext": { "3.0.0": null, "3.1.0": null, "3.2.0": null, "3.3.0-rc.1": null },
    // 0.4.0 needs a denext that doesn't exist yet → denext 3.2.0 with myplug 0.3.0.
    "@denext/myplug": {
      "0.1.0": "^3.0.0",
      "0.2.0": "^3.0.0",
      "0.3.0": "^3.2.0",
      "0.4.0": "^3.5.0",
    },
  });
  const plan = await planUpgrade(CONFIG, {}, lookups);
  assert(plan.ok);
  assertEquals(plan.steps, [
    { name: "@denext/denext", from: "3.0.0", to: "3.2.0" },
    { name: "@denext/myplug", from: "0.2.0", to: "0.3.0" },
  ]);
  assert(plan.changed);
  assertFalse(lookups.rangeCalls.includes("@denext/myplug@0.1.0"), "older versions are not tried");
});

Deno.test("plan: when the newest denext has no compatible package version, an older one is chosen", async () => {
  const plan = await planUpgrade(
    CONFIG,
    {},
    registry({
      "@denext/denext": { "3.0.0": null, "3.1.0": null, "3.2.0": null },
      "@denext/myplug": { "0.2.0": "~3.1.0" }, // only ever built against 3.1.x
    }),
  );
  assert(plan.ok);
  assertEquals(plan.steps.map((s) => s.to), ["3.1.0", "0.2.0"]);
});

Deno.test("plan: --to with no compatible package version is an error, never a skew", async () => {
  const lookups = registry({
    "@denext/denext": { "3.0.0": null, "3.2.0": null },
    "@denext/myplug": { "0.2.0": "~3.0.0" },
  });
  const plan = await planUpgrade(CONFIG, { to: "3.2.0" }, lookups);
  assertFalse(plan.ok);
  assert(!plan.ok && plan.reason.includes("@denext/myplug"), JSON.stringify(plan));
  const unknown = await planUpgrade(CONFIG, { to: "9.9.9" }, lookups);
  assert(!unknown.ok && unknown.reason.includes("not a published version"));
  const none = await planUpgrade('{"imports":{}}', {}, lookups);
  assert(!none.ok && none.reason.includes("no versioned"));
});

Deno.test("plan: a package that imports no denext keeps its major unless --allow-major; up to date is a no-op", async () => {
  const lookups = registry({
    "@denext/denext": { "3.0.0": null },
    "@denext/myplug": { "0.2.0": null, "0.2.5": null, "0.9.0": null },
  });
  const plan = await planUpgrade(CONFIG, {}, lookups);
  assert(plan.ok);
  // ^0.2.0 admits 0.2.x only: 0.9.0 is a breaking release nothing ties to denext's version.
  assertEquals(plan.steps.map((s) => s.to), ["3.0.0", "0.2.5"]);
  const major = await planUpgrade(CONFIG, { allowMajor: true }, lookups);
  assert(major.ok);
  assertEquals(major.steps.map((s) => s.to), ["3.0.0", "0.9.0"]);
  const current = await planUpgrade(
    CONFIG,
    {},
    registry({ "@denext/denext": { "3.0.0": null }, "@denext/myplug": { "0.2.0": "^3.0.0" } }),
  );
  assert(current.ok && !current.changed);
});

Deno.test("plan: the whole version history is searched, newest first, for a compatible set", async () => {
  // Ten newer myplug releases need a denext that doesn't exist; 0.3.0 is the one that fits.
  const myplug: Record<string, string | null> = { "0.2.0": "^3.0.0", "0.3.0": "^3.0.0" };
  for (let minor = 4; minor < 14; minor++) myplug[`0.${minor}.0`] = "^9.0.0";
  const plan = await planUpgrade(
    CONFIG,
    {},
    registry({ "@denext/denext": { "3.0.0": null }, "@denext/myplug": myplug }),
  );
  assert(plan.ok, JSON.stringify(plan));
  assertEquals(plan.steps.map((s) => s.to), ["3.0.0", "0.3.0"]);
  // And denext targets: only the oldest of ten newer denext releases fits the plugin.
  const denext: Record<string, null> = {};
  for (let minor = 0; minor < 10; minor++) denext[`3.${minor}.0`] = null;
  const older = await planUpgrade(
    CONFIG,
    {},
    registry({ "@denext/denext": denext, "@denext/myplug": { "0.2.0": "~3.1.0" } }),
  );
  assert(older.ok, JSON.stringify(older));
  assertEquals(older.steps.map((s) => s.to), ["3.1.0", "0.2.0"]);
});

Deno.test("plan: a JSR read that fails is an error, never an incompatible version", async () => {
  const lookups = registry({
    "@denext/denext": { "3.0.0": null, "3.2.0": null },
    // 0.3.0's deno.json can't be read (`undefined`): the plan must not quietly settle on 0.2.0.
    "@denext/myplug": { "0.2.0": "^3.0.0", "0.3.0": undefined as unknown as null },
  });
  const plan = await planUpgrade(CONFIG, {}, lookups);
  assert(!plan.ok, JSON.stringify(plan));
  assert(
    plan.reason.includes("couldn't reach JSR") && plan.reason.includes("@denext/myplug@0.3.0"),
  );
  const noVersions = await planUpgrade(
    CONFIG,
    {},
    registry({ "@denext/denext": { "3.0.0": null } }),
  );
  assert(
    !noVersions.ok && noVersions.reason.includes("couldn't reach JSR"),
    JSON.stringify(noVersions),
  );
});

Deno.test("plan: --to an older denext is refused unless --allow-downgrade", async () => {
  const config = '{"imports":{"denext":"jsr:@denext/denext@^3.2.0"}}';
  const lookups = registry({ "@denext/denext": { "3.0.0": null, "3.2.0": null } });
  const back = await planUpgrade(config, { to: "3.0.0" }, lookups);
  assert(!back.ok && back.reason.includes("--allow-downgrade"), JSON.stringify(back));
  const allowed = await planUpgrade(config, { to: "3.0.0", allowDowngrade: true }, lookups);
  assert(allowed.ok);
  assertEquals(allowed.steps[0], { name: "@denext/denext", from: "3.2.0", to: "3.0.0" });
});

Deno.test("findPins / applyUpgrade: the jsr:/@denext/denext@…/ import-map prefix form", () => {
  const text = '{"imports":{"denext/":"jsr:/@denext/denext@^3.0.0/"}}';
  assertEquals(findPins(text), [{ name: "@denext/denext", version: "3.0.0" }]);
  assertEquals(
    applyUpgrade(text, [{ name: "@denext/denext", from: "3.0.0", to: "3.2.0" }]),
    '{"imports":{"denext/":"jsr:/@denext/denext@^3.2.0/"}}',
  );
});

Deno.test("denext upgrade: workspace members' deno.json move with the root; a missing one is reported", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_upgrade_ws_" });
  const member = '{"imports":{"denext":"jsr:@denext/denext@^3.0.0"}}\n';
  await Deno.writeTextFile(
    join(dir, "deno.json"),
    '{"workspace":["./apps/*","./gone"],"imports":{"denext":"jsr:@denext/denext@^3.0.0"}}\n',
  );
  await Deno.mkdir(join(dir, "apps/web"), { recursive: true });
  await Deno.writeTextFile(join(dir, "apps/web/deno.json"), member);
  const printed: string[] = [];
  const [log, err] = [console.log, console.error];
  console.log = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
  console.error = console.log;
  try {
    const code = await runUpgrade(
      {
        positionals: [dir],
        flags: {},
        global: { json: false, verbose: false, quiet: false },
        rest: [],
      } as CommandContext,
      registry({ "@denext/denext": { "3.0.0": null, "3.2.0": null } }),
    );
    assertEquals(code, 0, printed.join("\n"));
    assertEquals(
      await Deno.readTextFile(join(dir, "apps/web/deno.json")),
      member.replace("^3.0.0", "^3.2.0"),
    );
    assert(printed.join("\n").includes("workspace member ./gone"), printed.join("\n"));
  } finally {
    [console.log, console.error] = [log, err];
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("plan: a catalogued version's range comes from src/plugin/catalog.json, not the network", async () => {
  const entry = (CATALOG.plugins as { name: string; version: string; denext?: string }[])
    .find((p) => p.denext !== undefined)!;
  const denextVersion = entry.denext!.replace(/^[\^~]/, "");
  const config = `{"imports":{"denext":"jsr:@denext/denext@^${denextVersion}",` +
    `"p":"jsr:${entry.name}@^${entry.version}"}}`;
  const lookups = registry({
    "@denext/denext": { [denextVersion]: null },
    [entry.name]: { [entry.version]: "^999.0.0" }, // what the network would (wrongly) say
  });
  const plan = await planUpgrade(config, {}, lookups);
  assert(plan.ok, JSON.stringify(plan));
  assertEquals(plan.steps[1].to, entry.version);
  assertEquals(lookups.rangeCalls, [], "the catalog answered");
});

Deno.test("plan: a prerelease pin may move along its prereleases; a release pin never takes one", async () => {
  const rcConfig = '{"imports":{"denext":"jsr:@denext/denext@^3.3.0-rc.1"}}';
  const lookups = registry({
    "@denext/denext": { "3.2.0": null, "3.3.0-rc.1": null, "3.3.0-rc.2": null },
  });
  const rc = await planUpgrade(rcConfig, {}, lookups);
  assert(rc.ok);
  assertEquals(rc.steps[0].to, "3.3.0-rc.2");
  const release = await planUpgrade(
    '{"imports":{"denext":"jsr:@denext/denext@^3.2.0"}}',
    {},
    lookups,
  );
  assert(release.ok);
  assertEquals(release.steps[0].to, "3.2.0");
});

/**
 * Run the verb in a temp project (with `.vscode/settings.json` holding `settings`, when given);
 * returns the exit code, the output, the file after and the settings after.
 */
async function runIn(
  flags: Record<string, string | boolean>,
  json = false,
  settings?: string,
  files: Record<string, string> = {},
) {
  const dir = await Deno.makeTempDir({ prefix: "denext_upgrade_" });
  await Deno.writeTextFile(join(dir, "deno.json"), CONFIG);
  for (const [name, text] of Object.entries(files)) {
    await Deno.mkdir(dirname(join(dir, name)), { recursive: true });
    await Deno.writeTextFile(join(dir, name), text);
  }
  if (settings !== undefined) {
    await Deno.mkdir(join(dir, ".vscode"));
    await Deno.writeTextFile(join(dir, ".vscode", "settings.json"), settings);
  }
  const printed: string[] = [];
  const [log, err] = [console.log, console.error];
  console.log = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
  console.error = console.log;
  try {
    const code = await runUpgrade(
      {
        positionals: [dir],
        flags,
        global: { json, verbose: false, quiet: false },
        rest: [],
      } as CommandContext,
      registry({
        "@denext/denext": { "3.0.0": null, "3.2.0": null },
        "@denext/myplug": { "0.2.0": "^3.0.0" },
      }),
    );
    const editor = settings === undefined
      ? undefined
      : await Deno.readTextFile(join(dir, ".vscode", "settings.json"));
    return {
      code,
      out: printed.join("\n"),
      file: await Deno.readTextFile(join(dir, "deno.json")),
      editor,
    };
  } finally {
    [console.log, console.error] = [log, err];
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("denext upgrade: --dry-run and --check write nothing; --check exits 1 when out of date", async () => {
  const dry = await runIn({ "dry-run": true });
  assertEquals([dry.code, dry.file], [0, CONFIG]);
  assert(dry.out.includes("3.0.0 → 3.2.0"), dry.out);
  const check = await runIn({ check: true });
  assertEquals([check.code, check.file], [1, CONFIG]);
  const json = await runIn({ check: true }, true);
  const doc = JSON.parse(json.out);
  assertEquals([doc.ok, doc.changed, doc.written], [true, true, false]);
});

Deno.test("denext upgrade writes the plan into deno.json", async () => {
  const run = await runIn({});
  assertEquals(run.code, 0);
  const upgraded = CONFIG.replaceAll("denext@^3.0.0", "denext@^3.2.0").replace(
    "@3.0.0/",
    "@3.2.0/",
  );
  assertEquals(run.file, await denoDirExcludeUpdate(upgraded));
  assert(run.out.includes("Updated"), run.out);
});

Deno.test("denext upgrade adds the .deno/ exclude and the jail exceptions an older project lacks", async () => {
  const pkg = JSON.stringify({ dependencies: { sharp: "0.34.0" } });
  const run = await runIn({}, false, undefined, { "package.json": pkg });
  assertEquals(run.code, 0);
  const doc = JSON.parse(run.file.replace(/^\s*\/\/.*$/m, ""));
  assertEquals(doc.exclude, [".deno/"]);
  assert(run.out.includes('Added ".deno/"'), run.out);
  assert(
    doc.supplyChain?.jailScripts?.packages?.sharp !== undefined,
    `sharp's exception is written: ${run.file}`,
  );
  // --dry-run and --check only say so.
  const dry = await runIn({ "dry-run": true }, false, undefined, { "package.json": pkg });
  assertEquals(dry.file, CONFIG);
  assert(dry.out.includes('Would add ".deno/"'), dry.out);
  assert(dry.out.includes("sharp"), dry.out);
  const check = await runIn({ check: true }, true, undefined, { "package.json": pkg });
  assertEquals(check.file, CONFIG);
  assertEquals(JSON.parse(check.out).denoExclude, { written: false });
});

/** CONFIG as a pre-5.0 `denext create --desktop` wrote it: no-legacy-abort, raw packaging tasks. */
const LEGACY_CONFIG = CONFIG.replace(
  '"start": "deno run -A jsr:@denext/denext@3.0.0/cli start ."',
  '"start": "deno run -A jsr:@denext/denext@3.0.0/cli start .",\n' +
    '    "desktop:package": "deno run -A scripts/package-macos.ts",\n' +
    '    "desktop:package:linux": "deno run -A scripts/package-linux.ts",\n' +
    '    "desktop:package:windows": "deno run -A scripts/package-windows.ts --no-sign"',
).replace('"tasks": {', '"unstable": ["kv", "no-legacy-abort"],\n  "tasks": {');

Deno.test("denext upgrade drops no-legacy-abort and points the scaffold's packaging tasks at denext desktop package (5.0)", async () => {
  const run = await runIn({}, false, undefined, { "deno.json": LEGACY_CONFIG });
  assertEquals(run.code, 0);
  const doc = JSON.parse(run.file.replace(/^\s*\/\/.*$/m, ""));
  assertEquals(doc.unstable, ["kv"]);
  // Rewritten over the CLI the other tasks run, after the pin moved to 3.2.0.
  assertEquals(
    doc.tasks["desktop:package"],
    "deno run -A jsr:@denext/denext@^3.2.0/cli desktop package . --",
  );
  assertEquals(
    doc.tasks["desktop:package:linux"],
    "deno run -A jsr:@denext/denext@^3.2.0/cli desktop package . --target-os linux --",
  );
  // Edited by hand: left alone, and said so.
  assertEquals(
    doc.tasks["desktop:package:windows"],
    "deno run -A scripts/package-windows.ts --no-sign",
  );
  assert(run.out.includes('Removed "no-legacy-abort"'), run.out);
  assert(run.out.includes("Rewrote desktop:package, desktop:package:linux"), run.out);
  assert(
    run.out.includes("desktop:package:windows in deno.json runs a scripts/package-*.ts"),
    run.out,
  );
  // --dry-run only says so; --json lists it.
  const dry = await runIn({ "dry-run": true }, false, undefined, { "deno.json": LEGACY_CONFIG });
  assertEquals(dry.file, LEGACY_CONFIG);
  assert(dry.out.includes('Would remove "no-legacy-abort"'), dry.out);
  const json = await runIn({ check: true }, true, undefined, { "deno.json": LEGACY_CONFIG });
  const retired = JSON.parse(json.out).retiredConfig;
  assertEquals(retired.length, 1);
  assertEquals(retired[0].unstable, ["no-legacy-abort"]);
  assertEquals(retired[0].manual, ["desktop:package:windows"]);
  assertEquals(retired[0].written, false);
});

Deno.test("retiredConfigUpdate: the key goes once empty; nothing to do is null; no CLI task is manual", async () => {
  const only = await retiredConfigUpdate('{\n  // mine\n  "unstable": ["no-legacy-abort"]\n}\n');
  assert(only?.text.includes("// mine"), only?.text);
  assertEquals(JSON.parse(only!.text.replace(/^\s*\/\/.*$/m, "")).unstable, undefined);
  assertEquals(await retiredConfigUpdate('{"unstable":["kv"],"tasks":{"dev":"x"}}'), null);
  assertEquals(await retiredConfigUpdate("not json"), null);
  const noCli = await retiredConfigUpdate(
    '{"tasks":{"desktop:package":"deno run -A scripts/package-macos.ts"}}',
  );
  assertEquals([noCli?.tasks, noCli?.manual], [[], ["desktop:package"]]);
});

Deno.test("denoDirExcludeUpdate: added once, comments kept; a non-list exclude is left alone", async () => {
  const text = '{\n  // mine\n  "exclude": ["dist/"]\n}\n';
  const next = await denoDirExcludeUpdate(text);
  assert(next?.includes("// mine"), next ?? "");
  assertEquals(JSON.parse(next!.replace(/^\s*\/\/.*$/m, "")).exclude, ["dist/", ".deno/"]);
  assertEquals(await denoDirExcludeUpdate(next!), null, "already there");
  assertEquals(await denoDirExcludeUpdate('{ "exclude": ["./.deno"] }'), null);
  assertEquals(await denoDirExcludeUpdate('{ "exclude": "nope" }'), null);
  assertEquals(await denoDirExcludeUpdate("not json"), null);
});

Deno.test("denext upgrade adds the TypeScript 7 language server to Deno-LSP editor settings that chose none", async () => {
  const settings = '{\n  // the project\'s own\n  "deno.enable": true\n}\n';
  const tsgo =
    '{\n  "deno.unstable": ["tsgo-lsp"],\n  // the project\'s own\n  "deno.enable": true\n}\n';
  const dry = await runIn({ "dry-run": true }, false, settings);
  assertEquals([dry.code, dry.editor], [0, settings]);
  assert(dry.out.includes('Would add "deno.unstable": ["tsgo-lsp"]'), dry.out);
  const check = await runIn({ check: true }, true, settings);
  assertEquals(check.editor, settings, "--check writes nothing");
  assertEquals(JSON.parse(check.out).editorSettings.written, false);
  const run = await runIn({}, false, settings);
  assertEquals([run.code, run.editor], [0, tsgo]);
  assert(run.out.includes('Added "deno.unstable": ["tsgo-lsp"]'), run.out);
  // a deno.unstable of the project's own (TypeScript 6 kept with []) is never touched
  const kept = '{ "deno.enable": true, "deno.unstable": [] }\n';
  const own = await runIn({}, false, kept);
  assertEquals(own.editor, kept);
  assert(!own.out.includes("tsgo-lsp"), own.out);
});

Deno.test("jsrLookups: versions from meta.json (yanked dropped), the range from <version>/deno.json", async () => {
  const asked: string[] = [];
  const body = (value: unknown) =>
    new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const fakeFetch = ((input: URL) => {
    asked.push(input.href);
    if (input.pathname === "/@denext/myplug/meta.json") {
      return Promise.resolve(body({
        scope: "denext",
        name: "myplug",
        latest: "0.3.0",
        versions: {
          "0.3.0": { createdAt: "2026-10-20T17:41:55.906009Z" },
          "0.2.0": { yanked: true, createdAt: "2026-10-01T00:00:00Z" },
          "0.1.0": { createdAt: "not a date" },
        },
      }));
    }
    if (input.pathname === "/@denext/myplug/0.3.0/deno.json") {
      return Promise.resolve(body({ imports: { "@denext/denext": "jsr:@denext/denext@^3.2.0" } }));
    }
    if (input.pathname === "/@denext/myplug/0.1.0/deno.json") return Promise.resolve(body({}));
    return Promise.resolve(new Response("nope", { status: 404 }));
  }) as typeof fetch;
  const lookups = jsrLookups({ fetch: fakeFetch });
  assertEquals(await lookups.versions("@denext/myplug"), {
    latest: "0.3.0",
    versions: ["0.3.0", "0.1.0"],
    // Publish times for the dependency-age hold; an unparseable one is left out.
    published: { "0.3.0": "2026-10-20T17:41:55.906009Z" },
  });
  assertEquals(await lookups.denextRange("@denext/myplug", "0.3.0"), "^3.2.0");
  assertEquals(await lookups.denextRange("@denext/myplug", "0.1.0"), null, "no denext import");
  assertEquals(await lookups.denextRange("@denext/myplug", "0.9.0"), undefined, "unreadable");
  assertEquals(await lookups.versions("@denext/missing"), null);
  assert(asked.every((u) => u.startsWith("https://jsr.io/@denext/")), asked.join("\n"));
});

Deno.test("denext upgrade refreshes an existing deno.lock after writing (a --frozen install then passes)", async () => {
  // Up to 4.5.0 it rewrote deno.json and left deno.lock on the old pins, so a CI
  // `deno install --frozen` failed until someone ran a task.
  const reg = () =>
    registry({
      "@denext/denext": { "3.0.0": null, "3.2.0": null },
      "@denext/myplug": { "0.2.0": "^3.0.0" },
    });
  const run = async (flags: Record<string, boolean>, lock: boolean, refreshes: boolean) => {
    const dir = await Deno.makeTempDir({ prefix: "denext_upgrade_lock_" });
    await Deno.writeTextFile(join(dir, "deno.json"), CONFIG);
    if (lock) await Deno.writeTextFile(join(dir, "deno.lock"), '{ "version": "5" }\n');
    const refreshed: string[] = [];
    const printed: string[] = [];
    const [log, err] = [console.log, console.error];
    console.log = console.error = (...a: unknown[]) => void printed.push(a.map(String).join(" "));
    try {
      const code = await runUpgrade(
        {
          positionals: [dir],
          flags,
          global: { json: false },
          rest: [],
        } as unknown as CommandContext,
        reg(),
        (d) => {
          refreshed.push(d);
          return Promise.resolve(refreshes);
        },
      );
      return { code, refreshed: refreshed.map((d) => d === dir), out: printed.join("\n") };
    } finally {
      [console.log, console.error] = [log, err];
      await Deno.remove(dir, { recursive: true });
    }
  };
  const written = await run({}, true, true);
  assertEquals([written.code, written.refreshed], [0, [true]]);
  assert(written.out.includes("deno.lock refreshed"), written.out);
  assertEquals((await run({ "dry-run": true }, true, true)).refreshed, []);
  assertEquals((await run({}, false, true)).refreshed, [], "no lock: nothing to refresh");
  const failed = await run({}, true, false);
  assertEquals(failed.code, 0, "deno.json was still upgraded");
  assert(failed.out.includes("deno install"), failed.out);
});

Deno.test("denext upgrade: names the out-of-date native templates and the command that refreshes them", async () => {
  const ios = "ios/App/App/DenextAuthSessionPlugin.swift";
  const stale = AUTH_SESSION_TEMPLATE_VERSION - 1;
  const files = {
    [ios]: await renderMarkedTemplate("auth-session", stale, "// plugin\n"),
    "android/app/src/main/java/dev/denext/authsession/DenextAuthSessionPlugin.java":
      await renderMarkedTemplate("auth-session", AUTH_SESSION_TEMPLATE_VERSION, "// plugin\n"),
  };
  // --dry-run shows it (and changes no native file).
  const dry = await runIn({ "dry-run": true }, false, undefined, files);
  assertEquals(dry.code, 0);
  assert(dry.out.includes("Native templates older than this denext writes"), dry.out);
  assert(
    dry.out.includes(
      `auth-session  generation ${stale} → ${AUTH_SESSION_TEMPLATE_VERSION}: run ` +
        "`denext mobile add auth-session` (2 files)",
    ),
    dry.out,
  );
  assert(dry.out.includes("ship a new binary"), dry.out);
  // --json carries it.
  const json = await runIn({ "dry-run": true }, true, undefined, files);
  const doc = JSON.parse(json.out);
  assertEquals(doc.nativeTemplates.length, 1);
  assertEquals(doc.nativeTemplates[0].family, "auth-session");
  assertEquals(doc.nativeTemplates[0].command, "denext mobile add auth-session");
  // Current templates: nothing to say.
  const current = await runIn({ "dry-run": true }, true, undefined, {
    [ios]: await renderMarkedTemplate("auth-session", AUTH_SESSION_TEMPLATE_VERSION, "// p\n"),
  });
  assertEquals(JSON.parse(current.out).nativeTemplates, undefined);
});

Deno.test("runtimePinNotice: a project runtime pin the new denext refuses is named with its fix", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_upgrade_pin_" });
  try {
    const plan = {
      ok: true as const,
      changed: true,
      steps: [{ name: "@denext/denext", from: "4.22.0", to: "5.0.0" }],
    };
    const pinned = "3.0.0-denext.27";
    const entry = (maxDenext?: string): RuntimeChannelRelease => ({
      version: pinned,
      tag: `denext-runtime-v${pinned}`,
      deno: "2.9.8",
      releasedAt: "2026-11-01T00:00:00Z",
      minDenext: "4.20.0",
      ...(maxDenext ? { maxDenext } : {}),
      esbuild: "0.25.5",
      laufeyApi: 58,
      minGlibc: "2.27",
      doc: { sha256: "a".repeat(64), size: 1000 },
    });
    let reads = 0;
    const entries = (list: RuntimeChannelRelease[]) => () => {
      reads++;
      return Promise.resolve(list);
    };
    // No pin: nothing to say, and the channel is not read.
    await Deno.writeTextFile(join(dir, "deno.json"), "{}");
    assertEquals(await runtimePinNotice(dir, plan as never, entries([entry("4.99.0")])), null);
    assertEquals(reads, 0);
    const lock = { version: pinned, integrity: `sha256-${"b".repeat(64)}` };
    await Deno.writeTextFile(join(dir, "deno.json"), JSON.stringify({ denext: { runtime: lock } }));
    // The channel says the pinned release runs only up to 4.99.0: refused after the upgrade.
    const refused = await runtimePinNotice(dir, plan as never, entries([entry("4.99.0")]));
    assert(refused?.includes(`pins runtime ${pinned}`), String(refused));
    assert(refused?.includes("runs only up to denext 4.99.0"), String(refused));
    assert(refused?.includes("denext runtime use <version> --project"), String(refused));
    // Within its range: nothing to say.
    assertEquals(await runtimePinNotice(dir, plan as never, entries([entry()])), null);
    // No entry to judge by: a reminder of the same fix.
    const unknown = await runtimePinNotice(dir, plan as never, entries([]));
    assert(unknown?.includes("does not move"), String(unknown));
    // denext does not move: nothing to say.
    const same = { ...plan, steps: [{ name: "@denext/denext", from: "5.0.0", to: "5.0.0" }] };
    assertEquals(await runtimePinNotice(dir, same as never, entries([entry("4.99.0")])), null);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
