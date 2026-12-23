// `denext create` scaffolding: the generated file set/content, and that the
// generated app actually type-checks against the framework.

import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import * as esbuild from "../../src/build/esbuild/mod.ts";
import { type ScaffoldFile, scaffoldFiles, scaffoldProject } from "../../src/build/scaffold.ts";
import { FALLOW_VERSION } from "../../src/build/fallow-template.ts";
import {
  cefHelperEntitlements,
  macosSigningEntitlements,
  type MacosSigningEntitlementsOptions,
  V8_ENTITLEMENTS,
} from "../../src/build/desktop-macos-signing.ts";
import { macosCodesignArgs } from "../../src/build/code-signing.ts";
import { createTestApp, createTestClient } from "../../src/testing/mod.ts";
import { boundedOutput } from "../helpers/bounded-command.ts";

Deno.test("scaffoldFiles: plain project", () => {
  const files = scaffoldFiles({ dir: "/x" });
  const paths = files.map((f) => f.path).sort();
  assertEquals(paths, [
    ".gitignore",
    "README.md",
    "app/counter.tsx",
    "app/layout.tsx",
    "app/page.tsx",
    "deno.json",
    "public/styles.css",
  ]);
  const denoJson = files.find((f) => f.path === "deno.json")!.content;
  assertStringIncludes(denoJson, "jsr:@denext/denext");
  assertStringIncludes(denoJson, '"jsxImportSource": "denext"');
  assert(!files.some((f) => f.path === "denext.config.ts"), "no config without options");
  // The native TypeScript 7 check and the tsgo language server cache into `.deno/`.
  const gitignore = files.find((f) => f.path === ".gitignore")!.content.split("\n");
  assert(gitignore.includes(".deno/"), gitignore.join("\n"));
  // ...and the language server's `deno sync-types` writes a root tsconfig.json extending it.
  assert(gitignore.includes("/tsconfig.json"), gitignore.join("\n"));
});

Deno.test("scaffoldFiles: the page is a Server Component and the counter is a 'use client' island", () => {
  // ONE story, Next's: Server Components by default, interactivity in "use client" islands —
  // the same shape `denext generate component` writes and AGENTS.md teaches. A hooks-bearing
  // route would hydrate as a whole (the isomorphic-route compatibility path) and fail the
  // build the moment it imported a server-only `lib/db.ts`.
  const files = scaffoldFiles({ dir: "/x" });
  const page = files.find((f) => f.path === "app/page.tsx")!.content;
  assert(!page.includes("use client"), "the page must not be a client component");
  assert(!/\buse[A-Z]\w*\(/.test(page), `the page must not call a hook:\n${page}`);
  assert(!page.includes("onClick"), "the page must not carry an event handler");
  assertStringIncludes(page, 'import { Counter } from "./counter.tsx"');
  assertStringIncludes(page, "<Counter />");

  const counter = files.find((f) => f.path === "app/counter.tsx")!.content;
  assert(counter.startsWith('"use client";'), "the island opens with the directive");
  assertStringIncludes(counter, 'from "denext"');
  assertStringIncludes(counter, "useState(0)");
  assertStringIncludes(counter, "onClick=");
  assertStringIncludes(counter, "export function Counter()");
  // Tailwind variant: the classes move with the markup they style.
  const tw = scaffoldFiles({ dir: "/x", tailwind: true });
  assertStringIncludes(tw.find((f) => f.path === "app/counter.tsx")!.content, "text-green-600");
  assertStringIncludes(tw.find((f) => f.path === "app/page.tsx")!.content, "max-w-xl");
  // The README points at the island.
  assertStringIncludes(files.find((f) => f.path === "README.md")!.content, "app/counter.tsx");
});

Deno.test("scaffoldFiles: the minimal template has no island", () => {
  const files = scaffoldFiles({ dir: "/x", template: "minimal" });
  const paths = files.map((f) => f.path);
  assert(!paths.includes("app/counter.tsx"), "minimal is a bare page");
  const page = files.find((f) => f.path === "app/page.tsx")!.content;
  assert(!page.includes("counter"), "minimal's page imports nothing");
  assert(!files.find((f) => f.path === "README.md")!.content.includes("counter.tsx"));
});

Deno.test("scaffoldFiles: the lustre template is a Gleam project with an island, an element and a view", () => {
  const files = scaffoldFiles({ dir: "/x", template: "lustre" });
  const get = (path: string) => files.find((f) => f.path === path)?.content ?? "";
  assertEquals(files.map((f) => f.path).sort(), [
    ".gitignore",
    "README.md",
    "app/counter-element.tsx",
    "app/counter-island.tsx",
    "app/counter-view.ts",
    "app/layout.tsx",
    "app/page.tsx",
    "denext.config.ts",
    "deno.json",
    "gleam/gleam.toml",
    "gleam/src/counter.gleam",
    "public/styles.css",
  ]);
  const denoJson = JSON.parse(get("deno.json"));
  assertEquals(denoJson.imports["@gleam/"], "./gleam/build/dev/javascript/");
  assertStringIncludes(denoJson.imports["denext/gleam"], "jsr:@denext/denext@");
  const config = get("denext.config.ts");
  assertStringIncludes(config, 'import { gleam } from "denext/gleam";');
  assertStringIncludes(config, "plugins: [gleam()],");
  assertStringIncludes(get(".gitignore"), "gleam/build/");
  const toml = get("gleam/gleam.toml");
  assertStringIncludes(toml, 'target = "javascript"');
  assertStringIncludes(toml, "typescript_declarations = true");
  assertStringIncludes(toml, "lustre = ");
  // One helper each, from client modules where the browser runs it.
  assert(get("app/counter-island.tsx").startsWith('"use client";'));
  assertStringIncludes(get("app/counter-island.tsx"), "lustreIsland(lustre, counter.app()");
  assert(get("app/counter-element.tsx").startsWith('"use client";'));
  assertStringIncludes(get("app/counter-element.tsx"), '"lustre-counter"');
  assert(!get("app/counter-view.ts").includes("use client"), "the view is a server module");
  assertStringIncludes(get("app/counter-view.ts"), 'from "../.denext/lustre-server.ts"');
  const page = get("app/page.tsx");
  for (const tag of ["<CounterIsland", "<CounterElement", "<CounterView"]) {
    assertStringIncludes(page, tag);
  }
  assert(!page.includes("use client"), "the page is a Server Component");
  assertStringIncludes(get("README.md"), "gleam/src/counter.gleam");
  assert(!get("README.md").includes("app/counter.tsx"));
  // Under src/, the kits are one directory further up.
  const src = scaffoldFiles({ dir: "/x", template: "lustre", srcDir: true });
  assertStringIncludes(
    src.find((f) => f.path === "src/app/counter-island.tsx")!.content,
    'from "../../.denext/lustre.ts"',
  );
  // With Tailwind, the page carries the classes as the other templates' pages do.
  const tw = scaffoldFiles({ dir: "/x", template: "lustre", tailwind: true });
  assertStringIncludes(tw.find((f) => f.path === "app/page.tsx")!.content, "max-w-xl");
  assert(!page.includes("max-w-xl"));
});

Deno.test("scaffoldFiles: tailwind wires globals import + input + config", () => {
  const files = scaffoldFiles({ dir: "/x", tailwind: true });
  const paths = files.map((f) => f.path);
  assert(paths.includes("styles/tailwind.css"));
  assert(paths.includes("denext.config.ts"));
  assert(!paths.includes("public/styles.css"), "tailwind replaces the static stylesheet");
  assertStringIncludes(
    files.find((f) => f.path === "app/layout.tsx")!.content,
    'import "./globals.css"',
  );
  assertStringIncludes(files.find((f) => f.path === "denext.config.ts")!.content, "tailwind:");
});

Deno.test("scaffoldFiles: src-dir + compiler", () => {
  const files = scaffoldFiles({ dir: "/x", srcDir: true, compiler: true });
  const paths = files.map((f) => f.path);
  assert(paths.includes("src/app/page.tsx"));
  assert(paths.includes("src/app/layout.tsx"));
  assertStringIncludes(
    files.find((f) => f.path === "denext.config.ts")!.content,
    "reactCompiler: true,",
  );
});

Deno.test("scaffoldFiles: src-dir + tailwind writes output under src/app", () => {
  const files = scaffoldFiles({ dir: "/x", srcDir: true, tailwind: true });
  const config = files.find((f) => f.path === "denext.config.ts")!.content;
  // The compiled output must live where the layout imports it from (src/app).
  assertStringIncludes(config, 'output: "src/app/globals.css"');
  assertStringIncludes(
    files.find((f) => f.path === "src/app/layout.tsx")!.content,
    'import "./globals.css"',
  );
  // Generated output is gitignored.
  assertStringIncludes(files.find((f) => f.path === ".gitignore")!.content, "src/app/globals.css");
});

// Every keyword each scaffolded packaging script must mention.
// macOS: covers sign + universal + notarize.
const MACOS_PACKAGING_KEYWORDS = [
  "codesign",
  "lipo",
  "notarytool",
  "DENEXT_CODESIGN_IDENTITY",
  "--include",
  // Installers: the --format / desktop.installers plan, the .dmg default and the signed .pkg.
  "desktopInstallerPlan",
  "hdiutil",
  "productbuild",
  "DENEXT_INSTALLER_IDENTITY",
];
// Linux: builds via `deno desktop --target`, tars the bundle, and uses
// underscore-free arch labels (x64) so the .desktop survives.
const LINUX_PACKAGING_KEYWORDS = [
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  "tar",
  "appimagetool",
  '"x64"',
  "buildDesktopBundle",
  // Installers: the .deb (built by denext) by default, the .rpm through rpmbuild on request.
  "prepareDesktopPackage",
  "buildDesktopDeb",
  "buildDesktopRpm",
  "rpmbuild",
];
// Windows: builds the .exe via `deno desktop --target`, zips it, and
// Authenticode-signs when a cert is configured.
const WINDOWS_PACKAGING_KEYWORDS = [
  "x86_64-pc-windows-msvc",
  "aarch64-pc-windows-msvc",
  "signtool",
  "DENEXT_WINDOWS_CERT",
  "WebView2",
  "buildDesktopBundle",
  // Ships the VC++ runtime app-local so the packaged app needs no redistributable installed
  // (else it dies at launch with a silent 0xC0000135). Verified end-to-end on a real Windows box.
  // Only the DLLs the target arch imports, each checked to be its machine (bundleDesktopVcRuntime).
  "bundleDesktopVcRuntime(dir, arch)",
  // The closing note says the VC++ runtime was not bundled when it wasn't (a cross-build), and
  // names WebView2 only for a webview build (desktopWindowsTargetNote).
  "noVcRuntime",
  "desktopWindowsTargetNote(prepared.meta.backend, noVcRuntime)",
  // A signed CEF build is checked: CEF's bootstrap dies at launch on an untrusted signature.
  "desktopCheckCefSignature",
  // Installers: the signed .msi (WiX 5) by default, per-user or per-machine; the zip on request.
  "prepareDesktopPackage",
  "buildDesktopMsi",
  "ALLUSERS=1",
  "--version 5.0.2",
];

/** Asserts the desktop scaffold emits `script` and that it mentions every keyword. */
function assertPackagingScript(files: ScaffoldFile[], script: string, keywords: string[]) {
  const file = files.find((f) => f.path === script);
  assert(file, `desktop scaffold includes ${script}`);
  for (const kw of keywords) {
    assertStringIncludes(file!.content, kw);
  }
}

Deno.test("scaffoldFiles: desktop wires the deno-desktop entry, config block, and tasks", () => {
  const files = scaffoldFiles({ dir: "/x", desktop: true });
  const paths = files.map((f) => f.path);
  assert(paths.includes("desktop.ts"));
  const desktop = files.find((f) => f.path === "desktop.ts")!.content;
  // The serve + window plumbing lives in denext's desktop runtime; the entry is a
  // thin call to runDesktop() that resolves out/ relative to import.meta.url.
  assertStringIncludes(desktop, "runDesktop");
  assertStringIncludes(desktop, "denext/desktop");
  assertStringIncludes(desktop, "import.meta.url");
  // The entry resolves desktop.capabilities from the config's runtime slice (default deny when
  // absent), written from denext.config.ts; the scaffold emits both.
  assertStringIncludes(desktop, "resolveDesktopCapabilities");
  assertStringIncludes(desktop, 'import config from "./.deno-desktop/config.json"');
  assert(paths.includes("denext.config.ts"), "desktop scaffold emits denext.config.ts");
  assert(paths.includes(".deno-desktop/config.json"), "and the entry's first config slice");
  const dj = JSON.parse(files.find((f) => f.path === "deno.json")!.content);
  assertStringIncludes(dj.tasks.export, "export .");
  assertStringIncludes(dj.tasks.desktop, "desktop run .");
  // `desktop:package` runs the packaging script (which exports, builds with `out/`
  // embedded, code-signs, and can do multi-arch + notarization) through `denext desktop
  // package`, on denext's runtime: a plain `deno task` never runs the script on another Deno.
  // The trailing `--` hands a task's own arguments (`--arch universal`) to the script.
  assertMatch(dj.tasks["desktop:package"], /\/cli desktop package \. --$/);
  assertEquals(dj.desktop.app.identifier, "com.example.denext");
  assertStringIncludes(files.find((f) => f.path === ".gitignore")!.content, "dist/");
  // App-icon convention: an icons/ folder with instructions.
  const icons = files.find((f) => f.path === "icons/README.md");
  assert(icons, "desktop scaffold includes icons/README.md");
  assertStringIncludes(icons!.content, "app.icns");
  // The packaging script is scaffolded and covers sign + universal + notarize.
  assertPackagingScript(files, "scripts/package-macos.ts", MACOS_PACKAGING_KEYWORDS);
  // Linux packaging: a package-linux.ts + its task.
  assertMatch(dj.tasks["desktop:package:linux"], /\/cli desktop package \. --target-os linux --$/);
  assertPackagingScript(files, "scripts/package-linux.ts", LINUX_PACKAGING_KEYWORDS);
  // Windows packaging: a package-windows.ts + its task.
  assertMatch(
    dj.tasks["desktop:package:windows"],
    /\/cli desktop package \. --target-os windows --$/,
  );
  assertPackagingScript(files, "scripts/package-windows.ts", WINDOWS_PACKAGING_KEYWORDS);
});

Deno.test("desktop init refuses to overwrite an existing denext.config.ts", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_init_desktop_" });
  try {
    // A desktop scaffold now emits denext.config.ts (the entry imports it); init must never
    // clobber a config the user already has — it refuses rather than merging or overwriting.
    await Deno.writeTextFile(join(dir, "denext.config.ts"), "export default { csp: true };\n");
    await assertRejects(
      () => scaffoldProject({ dir, desktop: true, allowExisting: true }),
      Error,
      "denext.config.ts already exists",
    );
    // The user's config is untouched.
    assertEquals(
      await Deno.readTextFile(join(dir, "denext.config.ts")),
      "export default { csp: true };\n",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("scaffoldFiles: scaffolded macOS package script matches the examples/native copy", async () => {
  // The checked-in example is the browsable reference; keep it byte-identical to what
  // the scaffold emits so the two never drift.
  const scaffolded = scaffoldFiles({ dir: "/x", desktop: true })
    .find((f) => f.path === "scripts/package-macos.ts")!.content;
  const example = await Deno.readTextFile(
    new URL("../../examples/native/scripts/package-macos.ts", import.meta.url),
  );
  assertEquals(scaffolded, example);
});

Deno.test("scaffoldFiles: the macOS script sizes the .dmg image explicitly (hdiutil's estimate runs short)", () => {
  const src = scaffoldFiles({ dir: "/x", desktop: true })
    .find((f) => f.path === "scripts/package-macos.ts")!.content;
  const m = src.match(/function dmgSizeMb\(bytes: number\): number \{\n([\s\S]*?)\n\}\n/);
  assert(m, "dmgSizeMb helper present");
  const dmgSizeMb = new Function("bytes", m[1]) as (bytes: number) => number;
  const MiB = 1024 * 1024;
  assertEquals(dmgSizeMb(0), 64);
  assertEquals(dmgSizeMb(800 * MiB), 1000 + 64); // 25% headroom + 64 MiB
  assertEquals(dmgSizeMb(1), 65); // rounds up
  assertEquals(dmgSizeMb(MiB * 0.8 + 1), 66);
  assertStringIncludes(src, '"-size",');
  assertStringIncludes(src, "dmgSizeMb(await treeBytes(app))");
});

Deno.test("scaffoldFiles: the macOS script builds the .dmg at a private mount point, never under /Volumes", () => {
  // `hdiutil create -srcfolder` mounts its scratch image under /Volumes, which a sandboxed runner
  // refuses (and fails there intermittently): the script creates a blank read-write image, attaches
  // it with -mountrandom inside its own temp folder, fills it with ditto, detaches and converts.
  const src = scaffoldFiles({ dir: "/x", desktop: true })
    .find((f) => f.path === "scripts/package-macos.ts")!.content;
  assert(!src.includes("-srcfolder"), "no hdiutil create -srcfolder");
  assert(!src.includes("/Volumes/"), "no /Volumes path");
  const m = src.match(
    /async function makeDmg\(app: string\): Promise<string> \{\n([\s\S]*?)\n\}\n/,
  );
  assert(m, "makeDmg present");
  const body = m[1];
  const order = [
    '"create",',
    '"-fs",',
    '"HFS+",',
    '"attach",',
    '"-nobrowse",',
    '"-noautoopen",',
    '"-mountrandom",',
    '"-plist",',
    '"ditto", app',
    "await detachDmg(mount)",
    '"convert", rw, "-format", "UDZO"',
  ].map((needle) => {
    const at = body.indexOf(needle);
    assert(at >= 0, `makeDmg has ${needle}`);
    return at;
  });
  assertEquals(
    order,
    [...order].sort((a, b) => a - b),
    "create → attach → ditto → detach → convert",
  );
  // The scratch image lives in a temp folder beside the .dmg (the build's own out dir), which is
  // always removed, with a forced detach when the image is still attached.
  assertStringIncludes(body, 'Deno.makeTempDir({ dir: outDir, prefix: ".dmg-" })');
  assertStringIncludes(body, "} finally {");
  assertStringIncludes(body, '"detach", mount, "-force"');
  assertStringIncludes(body, "Deno.remove(tmp, { recursive: true })");
  // The mount point comes from `hdiutil attach -plist`, XML-unescaped.
  const entities = src.match(/const XML_ENTITIES: Record<string, string> = (\{[\s\S]*?\});\n/);
  const parse = src.match(
    /function plistMountPoint\(xml: string\): string \| undefined \{\n([\s\S]*?)\n\}\n/,
  );
  assert(entities && parse, "plistMountPoint present");
  const plistMountPoint = new Function(
    "xml",
    `const XML_ENTITIES = ${entities[1]};\n${parse[1].replace("e: string", "e")}`,
  ) as (xml: string) => string | undefined;
  const plist = `<plist><dict><key>system-entities</key><array>
<dict><key>dev-entry</key><string>/dev/disk9</string></dict>
<dict><key>dev-entry</key><string>/dev/disk9s1</string>
<key>mount-point</key>
\t<string>/out/.dmg-x/dmg.AbC &amp; &lt;1&gt;</string></dict></array></dict></plist>`;
  assertEquals(plistMountPoint(plist), "/out/.dmg-x/dmg.AbC & <1>");
  assertEquals(plistMountPoint("<plist><dict></dict></plist>"), undefined);
  // A busy volume is retried with backoff; only the last try forces the detach.
  assertStringIncludes(src, "async function detachDmg(mount: string, tries = 5)");
  assertStringIncludes(src, '...(last ? ["-force"] : [])');
  assertStringIncludes(src, "/busy/i.test(r.stderr)");
});

Deno.test("scaffoldFiles: the macOS script says deno desktop's ad-hoc pass is a pre-sign it replaces", () => {
  // `deno desktop` seals every bundle it compiles, ad-hoc when deno.json names no identity, and
  // logs 'Codesigning bundle with identity "-"' even when DENEXT_CODESIGN_IDENTITY is set. The
  // script cannot skip that pass, so it says what happens before the runtime's line appears.
  const src = scaffoldFiles({ dir: "/x", desktop: true })
    .find((f) => f.path === "scripts/package-macos.ts")!.content;
  const m = src.match(
    /function signingPlanNote\(identity: string \| undefined\): string \| undefined \{\n([\s\S]*?)\n\}\n/,
  );
  assert(m, "signingPlanNote helper present");
  const note = new Function("identity", m[1]) as (identity?: string) => string | undefined;
  assertEquals(note(undefined), undefined); // ad-hoc build: the unset-identity warning says it
  const id = "Developer ID Application: Example (TEAMID1234)";
  const said = note(id)!;
  assertStringIncludes(said, `'Codesigning bundle with identity "-"'`);
  assertStringIncludes(said, "ad-hoc pre-sign; re-signing with " + id);
  // Printed after the identity is known and before deno desktop runs; each re-sign names its identity.
  const printed = src.indexOf("if (signingPlan) console.log(signingPlan);");
  const built = src.indexOf("const artifacts = await buildArtifacts(opts, name);");
  assert(printed > 0 && printed < built, "the plan is printed before the build");
  assert(src.indexOf("const signing = await signingFromEnv();") < printed);
  const resign = src.indexOf(
    'console.log(`Re-signing ${app} with identity "${s.identity ?? "-"}"`);',
  );
  assert(resign > 0 && resign < src.indexOf("await sign(\n        app,"), "logged before sign()");
});

/** What the generated script's sign() ran, and each `--entitlements` plist's text by target. */
interface SignRun {
  calls: string[][];
  plists: Map<string, string>;
}

const SIGN_APP = "dist/My App.app";
const HELPER = (s: string) =>
  `${SIGN_APP}/Contents/Frameworks/laufey Helper${s}.app/Contents/MacOS/laufey Helper${s}`;

/**
 * The generated script's sign(), run against a CEF-shaped bundle with codesign mocked. `signed`
 * maps code to the entitlements plist it is signed with now (what deno desktop's pass applied).
 */
async function runScaffoldedSign(
  identity: string | undefined,
  entitlements?: string,
  signed: Record<string, string> = {},
): Promise<SignRun> {
  const src = scaffoldFiles({ dir: "/x", desktop: true })
    .find((f) => f.path === "scripts/package-macos.ts")!.content;
  const m = src.match(/\nasync function sign\(\n[\s\S]*?\n\}\n/);
  assert(m, "sign() present");
  // sign() is TypeScript: strip its types, then build it with its free names as parameters.
  const { code } = await esbuild.transform(m[0], { loader: "ts" });
  await esbuild.stop();
  const app = SIGN_APP;
  const files = [
    `${app}/Contents/MacOS/laufey`,
    `${app}/Contents/MacOS/laufey.dylib`,
    HELPER(" (Renderer)"),
    HELPER(" (GPU)"),
    HELPER(" (Plugin)"),
    HELPER(" (Alerts)"),
    HELPER(""),
    `${app}/Contents/Frameworks/Chromium Embedded Framework.framework/Versions/A/Libraries/libEGL.dylib`,
  ];
  const calls: string[][] = [];
  const plists = new Map<string, string>();
  const sign = new Function(
    "run",
    "machOFiles",
    "mainExecutable",
    "infoPlistString",
    "cefHelperEntitlements",
    "macosSigningEntitlements",
    "V8_ENTITLEMENTS",
    "macosCodesignArgs",
    `${code}\nreturn sign;`,
  );
  await sign(
    (cmd: string[]) => {
      calls.push(cmd);
      // Read the plist while it exists: sign() removes the ones it wrote once it is done.
      const at = cmd.indexOf("--entitlements");
      if (at > 0) plists.set(cmd[cmd.length - 1], Deno.readTextFileSync(cmd[at + 1]));
    },
    () => Promise.resolve(files),
    () => Promise.resolve(files[0]),
    (_app: string, key: string) =>
      Promise.resolve(key === "CFBundleIdentifier" ? "com.example.app" : ""),
    cefHelperEntitlements,
    (defaults: Record<string, boolean>, o: MacosSigningEntitlementsOptions) =>
      macosSigningEntitlements(defaults, {
        ...o,
        readSigned: (path) => Promise.resolve(signed[path] ?? ""),
      }),
    V8_ENTITLEMENTS,
    macosCodesignArgs,
  )(app, identity, entitlements, undefined, undefined);
  return { calls, plists };
}

/** A plist's `<key>` → `<true/>`/`<false/>` pairs (the entitlements here are all booleans). */
function plistBools(xml: string): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [, k, v] of xml.matchAll(/<key>([^<]+)<\/key>\s*<(true|false)\/>/g)) {
    out[k] = v === "true";
  }
  return out;
}

const JIT = "com.apple.security.cs.allow-jit";
const UNSIGNED_MEM = "com.apple.security.cs.allow-unsigned-executable-memory";
const NO_LIB_VALIDATION = "com.apple.security.cs.disable-library-validation";

Deno.test("scaffoldFiles: the macOS re-sign keeps what deno desktop's ad-hoc pass set up", async () => {
  // `deno desktop` (codesign_macos_bundle) signs every Mach-O in Contents/MacOS with
  // `--identifier <CFBundleIdentifier>` and each CEF helper .app with its own entitlements. The
  // script's Developer ID re-sign must not reset the runtime dylib's identifier to its file name
  // nor strip nested code's entitlements; explicit entitlements go on the bundle alone.
  const id = "Developer ID Application: Example (TEAMID1234)";
  const { calls } = await runScaffoldedSign(id);
  const target = (c: string[]) => c[c.length - 1];
  const app = SIGN_APP;
  const dylib = calls.find((c) => target(c) === `${app}/Contents/MacOS/laufey.dylib`)!;
  const at = dylib.indexOf("--identifier");
  assertEquals(dylib.slice(at, at + 2), ["--identifier", "com.example.app"]);
  const framed = calls.filter((c) => target(c).includes("/Frameworks/"));
  assertEquals(framed.length, 6);
  // Code with no Chromium default (the runtime dylib, the framework's libraries, the plain and
  // Alerts helpers) keeps its entitlements as they are.
  const plain = [dylib, ...framed.filter((c) => !/\((Renderer|GPU|Plugin)\)/.test(target(c)))];
  assertEquals(plain.length, 4);
  for (const nested of plain) {
    assert(nested.includes("--preserve-metadata=entitlements"), nested.join(" "));
    assert(!nested.includes("--entitlements"), nested.join(" "));
  }
  for (const nested of [dylib, ...framed]) {
    assert(nested.includes("--timestamp") && nested.includes("runtime"), nested.join(" "));
    assertEquals(nested.slice(-3), ["-s", id, target(nested)]);
  }
  // Code inside a helper or the framework keeps its own (Info.plist / file) identifier.
  for (const c of framed) assert(!c.includes("--identifier"), c.join(" "));
  // The main executable is signed through the bundle, which comes last but for the verify.
  assert(!calls.some((c) => target(c) === `${app}/Contents/MacOS/laufey`));
  assertEquals(calls[calls.length - 2].slice(0, 6), [
    "codesign",
    "--force",
    "--timestamp",
    "--options",
    "runtime",
    "--entitlements",
  ]);
  assertEquals(calls[calls.length - 2].slice(7), ["-s", id, app]);
  assertEquals(calls[calls.length - 1], ["codesign", "--verify", "--deep", "--strict", app]);
  // Ad-hoc (no identity): the same identifier, every entitlement preserved, no timestamp.
  const adhoc = (await runScaffoldedSign(undefined, "ent.plist")).calls;
  const adhocDylib = adhoc.find((c) => target(c) === `${app}/Contents/MacOS/laufey.dylib`)!;
  assert(adhocDylib.includes("--timestamp=none") && adhocDylib.includes("com.example.app"));
  for (const c of adhoc.slice(0, -1)) {
    assert(c.includes("--preserve-metadata=entitlements"), c.join(" "));
    assert(!c.includes("--entitlements"), c.join(" "));
  }
  assertEquals(adhoc[adhoc.length - 2].slice(3), [
    "--preserve-metadata=entitlements",
    "-s",
    "-",
    app,
  ]);
});

Deno.test("scaffoldFiles: an ad-hoc re-sign leaves the Hardened Runtime off, as deno desktop's pass does", async () => {
  // Without an identity (a reseal after the launch config, a universal lipo merge) the Hardened
  // Runtime is not wanted: only notarization needs it, and that needs a real identity. With it on,
  // the ad-hoc signature would deny V8 (main executable) and the CEF Renderer / GPU helpers the
  // executable memory their JIT needs, since this path applies no JIT entitlements.
  // codesign_one in the runtime's cli/tools/desktop.rs skips `--options runtime` for identity "-";
  // the re-sign matches it.
  const app = SIGN_APP;
  const { calls, plists } = await runScaffoldedSign(undefined);
  assertEquals(plists.size, 0);
  const adhoc = (target: string, ident: string[] = []) => [
    "codesign",
    "--force",
    "--timestamp=none",
    "--preserve-metadata=entitlements",
    ...ident,
    "-s",
    "-",
    target,
  ];
  assertEquals(calls, [
    adhoc(`${app}/Contents/MacOS/laufey.dylib`, ["--identifier", "com.example.app"]),
    ...[" (Renderer)", " (GPU)", " (Plugin)", " (Alerts)", ""].map((s) => adhoc(HELPER(s))),
    adhoc(
      `${app}/Contents/Frameworks/Chromium Embedded Framework.framework/Versions/A/Libraries/libEGL.dylib`,
    ),
    adhoc(app),
    ["codesign", "--verify", "--deep", "--strict", app],
  ]);
  // Explicit entitlements do not change an ad-hoc pass either: no runtime, no plist.
  assertEquals((await runScaffoldedSign(undefined, "ent.plist")).calls, calls);
});

Deno.test("scaffoldFiles: a Developer ID re-sign grants V8 and the CEF helpers their JIT entitlements", async () => {
  // Under the Hardened Runtime V8 cannot map JIT code without allow-jit. The main executable
  // hosts V8 (Deno): it gets Deno's release-signing set (cli/entitlements.plist) minus the two
  // injection-widening keys; Chromium's Renderer / GPU helpers get allow-jit and its Plugin
  // helper allow-unsigned-executable-memory + disable-library-validation.
  const id = "Developer ID Application: Example (TEAMID1234)";
  const v8 = { [JIT]: true, [UNSIGNED_MEM]: true, [NO_LIB_VALIDATION]: true };
  const { calls, plists } = await runScaffoldedSign(id);
  const exact = (target: string) => calls.find((c) => c[c.length - 1] === target)!;
  for (
    const [helper, want] of [
      [HELPER(" (Renderer)"), { [JIT]: true }],
      [HELPER(" (GPU)"), { [JIT]: true }],
      [HELPER(" (Plugin)"), { [UNSIGNED_MEM]: true, [NO_LIB_VALIDATION]: true }],
    ] as const
  ) {
    const c = exact(helper);
    const at = c.indexOf("--entitlements");
    assertEquals(c.slice(0, at), ["codesign", "--force", "--timestamp", "--options", "runtime"]);
    assertEquals(c.slice(at + 2), ["-s", id, helper]);
    assertEquals(plistBools(plists.get(helper)!), want);
  }
  assertEquals(plistBools(plists.get(SIGN_APP)!), v8);
  assertStringIncludes(plists.get(SIGN_APP)!, "<!DOCTYPE plist");
  // sign() removes the plists it wrote.
  for (const c of calls) {
    const at = c.indexOf("--entitlements");
    if (at > 0) assertEquals(await Deno.stat(c[at + 1]).catch(() => null), null);
  }

  // Explicit entitlements: the JIT keys are merged in, but a key the plist sets (false too) wins.
  const dir = await Deno.makeTempDir();
  try {
    const explicit = join(dir, "ent.plist");
    await Deno.writeTextFile(
      explicit,
      `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>` +
        `<key>com.apple.security.device.camera</key><true/>` +
        `<key>${NO_LIB_VALIDATION}</key><false/></dict></plist>\n`,
    );
    const merged = await runScaffoldedSign(id, explicit);
    assertEquals(plistBools(merged.plists.get(SIGN_APP)!), {
      "com.apple.security.device.camera": true,
      [NO_LIB_VALIDATION]: false,
      [JIT]: true,
      [UNSIGNED_MEM]: true,
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }

  // Without explicit ones, what deno desktop's pass applied is kept and the defaults join it.
  const prior = `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>` +
    `<key>com.apple.security.device.audio-input</key><true/></dict></plist>\n`;
  const kept = await runScaffoldedSign(id, undefined, {
    [SIGN_APP]: prior,
    [HELPER(" (Renderer)")]: prior,
  });
  assertEquals(plistBools(kept.plists.get(SIGN_APP)!), {
    "com.apple.security.device.audio-input": true,
    ...v8,
  });
  assertEquals(plistBools(kept.plists.get(HELPER(" (Renderer)"))!), {
    "com.apple.security.device.audio-input": true,
    [JIT]: true,
  });
});

Deno.test("scaffoldFiles: scaffolded Windows package script matches the examples/native copy", async () => {
  const scaffolded = scaffoldFiles({ dir: "/x", desktop: true })
    .find((f) => f.path === "scripts/package-windows.ts")!.content;
  const example = await Deno.readTextFile(
    new URL("../../examples/native/scripts/package-windows.ts", import.meta.url),
  );
  assertEquals(scaffolded, example);
});

Deno.test("scaffoldFiles: scaffolded Linux package script matches the examples/native copy", async () => {
  const scaffolded = scaffoldFiles({ dir: "/x", desktop: true })
    .find((f) => f.path === "scripts/package-linux.ts")!.content;
  const example = await Deno.readTextFile(
    new URL("../../examples/native/scripts/package-linux.ts", import.meta.url),
  );
  assertEquals(scaffolded, example);
});

// examples/rn-desktop is the other checked-in desktop reference (react-native-web + Deno Desktop);
// its packaging scripts are the SAME least-privilege scaffold template, so pin them byte-identical
// too — a scaffold-template change must update both examples or these fail.
for (const os of ["macos", "linux", "windows"] as const) {
  Deno.test(`scaffoldFiles: scaffolded ${os} package script matches the examples/rn-desktop copy`, async () => {
    const scaffolded = scaffoldFiles({ dir: "/x", desktop: true })
      .find((f) => f.path === `scripts/package-${os}.ts`)!.content;
    const example = await Deno.readTextFile(
      new URL(`../../examples/rn-desktop/scripts/package-${os}.ts`, import.meta.url),
    );
    assertEquals(scaffolded, example);
  });
}

Deno.test("scaffoldFiles: capacitor wires config, package.json, and mobile tasks", () => {
  const files = scaffoldFiles({ dir: "/x", capacitor: true });
  const paths = files.map((f) => f.path);
  assert(paths.includes("capacitor.config.ts"));
  assert(paths.includes("package.json"));
  assertStringIncludes(
    files.find((f) => f.path === "capacitor.config.ts")!.content,
    'webDir: "out"', // matches denext's static export dir
  );
  const pkg = JSON.parse(files.find((f) => f.path === "package.json")!.content);
  // Capacitor 8: the CLI, core and both native platforms on one release range.
  for (const name of ["cli", "core", "ios", "android"]) {
    assertEquals(pkg.devDependencies[`@capacitor/${name}`], "8.6.0", `@capacitor/${name}`);
  }
  const dj = JSON.parse(files.find((f) => f.path === "deno.json")!.content);
  assertEquals(dj.imports["@capacitor/cli"], "npm:@capacitor/cli@8.6.0");
  // mobile:sync exports first, then syncs `out/` with the pinned CLI.
  assert(dj.tasks["mobile:sync"].startsWith("deno task export && "), dj.tasks["mobile:sync"]);
  assertStringIncludes(dj.tasks["mobile:sync"], "npm:@capacitor/cli@8.6.0 sync");
  // …stamping the export's OTA manifest in between, so the bundled UI knows its version.
  assertStringIncludes(dj.tasks["mobile:sync"], "/cli ota manifest out && ");
  assert(
    dj.tasks["mobile:sync"].indexOf("ota manifest out") <
      dj.tasks["mobile:sync"].indexOf("cli@8.6.0 sync"),
  );
  // Over-the-air UI updates install into the committed native projects on demand.
  assertStringIncludes(dj.tasks["mobile:add-ota"], "/cli mobile add-ota .");
  assertStringIncludes(dj.tasks["mobile:ios"], "@capacitor/cli@8.6.0 open ios");
  assertStringIncludes(dj.tasks["mobile:android"], "@capacitor/cli@8.6.0 open android");
  const gi = files.find((f) => f.path === ".gitignore")!.content.split("\n");
  assert(gi.includes("node_modules/"));
  // Capacitor 8 (Swift Package Manager) native projects are committed: only their build
  // outputs and the web assets `cap sync` copies in are ignored, never the whole platform dir.
  assert(!gi.includes("ios/") && !gi.includes("android/"), "ios/ + android/ stay tracked");
  assert(gi.includes("ios/App/App/public/"), "synced iOS web assets are ignored");
  assert(gi.includes("android/app/src/main/assets/public/"), "synced Android web assets ignored");
  assert(gi.includes("android/app/build/"), "Android build output is ignored");
});

Deno.test("scaffoldFiles: compatibilityMode adds React + Next import aliases", () => {
  const files = scaffoldFiles({ dir: "/x", compatibilityMode: true });
  const dj = JSON.parse(files.find((f) => f.path === "deno.json")!.content);
  assertStringIncludes(dj.imports["react"], "@denext/denext");
  assertStringIncludes(dj.imports["react"], "/react");
  assertStringIncludes(dj.imports["react-dom"], "/react-dom");
  assertStringIncludes(dj.imports["react/jsx-runtime"], "/react/jsx-runtime");
  assertStringIncludes(dj.imports["react/compiler-runtime"], "/react/compiler-runtime");
  assertStringIncludes(dj.imports["next/"], "/next/"); // prefix maps all next/* submodules
  assertStringIncludes(dj.imports["react-is"], "/react-is");
  assertStringIncludes(dj.imports["next-intl"], "/next-intl");
  assertStringIncludes(dj.imports["next-intl/"], "/next-intl/");
  assertStringIncludes(dj.imports["better-sqlite3"], "/better-sqlite3");
  // Off by default.
  const plain = JSON.parse(
    scaffoldFiles({ dir: "/x" }).find((f) => f.path === "deno.json")!.content,
  );
  assert(!("react" in plain.imports), "no react/next aliases without --compatibility");
});

Deno.test("scaffoldFiles: desktop + capacitor together share one static-export task", () => {
  const files = scaffoldFiles({ dir: "/x", desktop: true, capacitor: true });
  const paths = files.map((f) => f.path);
  assert(paths.includes("desktop.ts") && paths.includes("capacitor.config.ts"));
  const dj = JSON.parse(files.find((f) => f.path === "deno.json")!.content);
  // Both native targets consume the same `out/` static export — Capacitor via its
  // webDir, the desktop entry via runDesktop() (which defaults to out/).
  assertStringIncludes(dj.tasks.export, "export .");
  assertStringIncludes(files.find((f) => f.path === "capacitor.config.ts")!.content, '"out"');
  assertStringIncludes(files.find((f) => f.path === "desktop.ts")!.content, "runDesktop");
});

Deno.test("scaffoldFiles: the start task runs least-privilege (not -A) but can write the durable cache", () => {
  const files = scaffoldFiles({ dir: "/x" });
  const dj = JSON.parse(files.find((f) => f.path === "deno.json")!.content);
  assertStringIncludes(
    dj.tasks.start,
    "--allow-net --allow-read --allow-env --allow-write=.denext",
  );
  assert(!dj.tasks.start.includes(" -A "), "start must not grant all permissions");
  // The default cache store is node:sqlite under .denext/ — without this grant it silently
  // downgrades to the per-process memory store. Write is scoped to that one directory.
  assert(!/--allow-write(?![=])/.test(dj.tasks.start), "write must be scoped, not blanket");
  // dev/build bundle (and spawn tooling), so they keep -A and need no separate write grant.
  assertStringIncludes(dj.tasks.dev, "deno run -A ");
  assertStringIncludes(dj.tasks.build, "deno run -A ");
});

Deno.test("scaffoldProject refuses a non-empty directory", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_scaffold_" });
  try {
    await Deno.writeTextFile(join(dir, "existing.txt"), "x");
    let threw = false;
    try {
      await scaffoldProject({ dir });
    } catch {
      threw = true;
    }
    assert(threw, "should refuse to scaffold into a non-empty dir");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("scaffoldProject writes the .vscode files that turn on the Deno LSP (unless vscode: false)", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_scaffold_" });
  try {
    const written = await scaffoldProject({ dir });
    // Reported relative, like every other scaffolded path.
    assert(written.includes(".vscode/settings.json"), written.join(", "));
    assert(written.includes(".vscode/extensions.json"), written.join(", "));
    assert(written.includes("app/counter.tsx"), "the island is written to disk");
    const settings = JSON.parse(await Deno.readTextFile(join(dir, ".vscode", "settings.json")));
    assertEquals(settings["deno.enable"], true);
    // The editor's Deno language server runs TypeScript 7 (tsgo) by default.
    assertEquals(settings["deno.unstable"], ["tsgo-lsp"]);
    const ext = JSON.parse(await Deno.readTextFile(join(dir, ".vscode", "extensions.json")));
    assertEquals(ext.recommendations, ["denoland.vscode-deno"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }

  const bare = await Deno.makeTempDir({ prefix: "denext_scaffold_" });
  try {
    const written = await scaffoldProject({ dir: bare, vscode: false });
    assert(!written.some((p) => p.startsWith(".vscode/")), "--no-vscode writes no editor files");
    let exists = true;
    try {
      await Deno.stat(join(bare, ".vscode"));
    } catch {
      exists = false;
    }
    assert(!exists, ".vscode/ must not be created");
    assert(!(await Deno.readTextFile(join(bare, "README.md"))).includes(".vscode"));
  } finally {
    await Deno.remove(bare, { recursive: true });
  }
});

Deno.test("init merges into an existing .vscode/settings.json instead of refusing or clobbering", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_init_" });
  try {
    await Deno.mkdir(join(dir, ".vscode"));
    // VSCode settings are JSONC — a comment must not make the file unreadable.
    await Deno.writeTextFile(
      join(dir, ".vscode", "settings.json"),
      '{\n  // keep me\n  "editor.tabSize": 2\n}\n',
    );
    await Deno.writeTextFile(
      join(dir, ".vscode", "extensions.json"),
      '{ "recommendations": ["esbenp.prettier-vscode"] }\n',
    );
    const written = await scaffoldProject({ dir, allowExisting: true });
    assert(written.includes(".vscode/settings.json"));
    const settings = JSON.parse(await Deno.readTextFile(join(dir, ".vscode", "settings.json")));
    assertEquals(settings, {
      "editor.tabSize": 2,
      "deno.enable": true,
      "deno.unstable": ["tsgo-lsp"],
    });
    const ext = JSON.parse(await Deno.readTextFile(join(dir, ".vscode", "extensions.json")));
    assertEquals(ext.recommendations, ["esbenp.prettier-vscode", "denoland.vscode-deno"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name: "init refuses a dangling symlink where it would write (the write would create its target)",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const dir = await Deno.makeTempDir({ prefix: "denext_init_link_" });
    const outside = await Deno.makeTempDir({ prefix: "denext_init_outside_" });
    try {
      await Deno.symlink(join(outside, "planted.json"), join(dir, "deno.json"));
      let err: unknown;
      try {
        await scaffoldProject({ dir, allowExisting: true });
      } catch (e) {
        err = e;
      }
      assert(err instanceof Error && err.message.includes("deno.json already exists"), String(err));
      const created: string[] = [];
      for await (const e of Deno.readDir(outside)) created.push(e.name);
      assertEquals(created, [], "nothing was written through the link");
    } finally {
      await Deno.remove(dir, { recursive: true });
      await Deno.remove(outside, { recursive: true });
    }
  },
});

Deno.test("init scaffolds into an existing dir but won't overwrite existing files", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_init_" });
  try {
    // A pre-existing unrelated file (e.g. a git repo's README) is fine for init.
    await Deno.writeTextFile(join(dir, "README.md"), "# my project\n");
    const written = await scaffoldProject({ dir, allowExisting: true });
    assert(written.includes("app/page.tsx"));
    assertEquals(await Deno.readTextFile(join(dir, "README.md")), "# my project\n");

    // A second init must refuse (deno.json now exists).
    let threw = false;
    try {
      await scaffoldProject({ dir, allowExisting: true });
    } catch {
      threw = true;
    }
    assert(threw, "init must refuse to overwrite an existing generated file");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("scaffoldFiles: fallow writes the gate, its tasks and the agent guide", () => {
  const files = scaffoldFiles({ dir: "/x", fallow: true });
  const paths = files.map((f) => f.path);
  for (
    const p of [
      "fallow.toml",
      ".githooks/pre-commit",
      "scripts/coverage-to-istanbul.ts",
      "AGENTS.md",
      "CLAUDE.md",
    ]
  ) {
    assert(paths.includes(p), `missing ${p}`);
  }
  const tasks = JSON.parse(files.find((f) => f.path === "deno.json")!.content).tasks;
  assertEquals(tasks.fallow, `deno run -A npm:fallow@${FALLOW_VERSION}`);
  assertStringIncludes(tasks["fallow:audit"], `npm:fallow@${FALLOW_VERSION} audit`);
  assertStringIncludes(tasks["coverage:fallow"], "deno test -A --coverage=coverage/profile");
  assertStringIncludes(tasks["coverage:fallow"], "scripts/coverage-to-istanbul.ts");
  // Enabling the hook is the developer's step: the task only points git at .githooks/.
  assertEquals(tasks["hooks:install"], "git config core.hooksPath .githooks");
  const gitignore = files.find((f) => f.path === ".gitignore")!.content;
  assertStringIncludes(gitignore, "coverage/\n.fallow/\n");
  // The hook is written executable and runs the gate through the pinned task.
  const hook = files.find((f) => f.path === ".githooks/pre-commit")!;
  assertEquals(hook.mode, 0o755);
  assert(hook.content.startsWith("#!/bin/sh"));
  assertStringIncludes(hook.content, "task fallow:audit $BASE $COV");
  // fallow.toml declares denext's path-loaded conventions as entry points.
  const toml = files.find((f) => f.path === "fallow.toml")!.content;
  for (const e of ["**/app/**/page.tsx", "denext.config.ts", "middleware.ts", "jobs/*.ts"]) {
    assertStringIncludes(toml, `"${e}"`);
  }
  assertStringIncludes(toml, '".denext/**"');
  assertStringIncludes(files.find((f) => f.path === "AGENTS.md")!.content, "## Fallow task map");
  assertStringIncludes(files.find((f) => f.path === "README.md")!.content, "hooks:install");
});

Deno.test("scaffoldFiles: without fallow nothing of it is written", () => {
  for (const opts of [{ dir: "/x" }, { dir: "/x", fallow: false }]) {
    const files = scaffoldFiles(opts);
    const paths = files.map((f) => f.path);
    for (const p of ["fallow.toml", ".githooks/pre-commit", "AGENTS.md", "CLAUDE.md"]) {
      assert(!paths.includes(p), `unexpected ${p}`);
    }
    assert(!paths.some((p) => p.startsWith("scripts/")));
    const denoJson = files.find((f) => f.path === "deno.json")!.content;
    assert(!denoJson.includes("fallow"), denoJson);
    assert(!denoJson.includes("hooks:install"), denoJson);
    assert(!files.find((f) => f.path === ".gitignore")!.content.includes("coverage/"));
    assert(!files.find((f) => f.path === "README.md")!.content.includes("fallow"));
  }
});

Deno.test("scaffoldFiles: the scaffolded coverage converter matches denext's own script", async () => {
  // One source of truth: the converter `coverage:fallow` runs in an app is denext's own
  // scripts/coverage-to-istanbul.ts (tested by tests/coverage-to-istanbul.test.ts).
  const scaffolded = scaffoldFiles({ dir: "/x", fallow: true })
    .find((f) => f.path === "scripts/coverage-to-istanbul.ts")!.content;
  const repo = await Deno.readTextFile(
    new URL("../../scripts/coverage-to-istanbul.ts", import.meta.url),
  );
  assertEquals(scaffolded, repo);
});

Deno.test("scaffoldProject writes the fallow hook executable and init keeps an existing AGENTS.md", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_fallow_" });
  try {
    await Deno.writeTextFile(join(dir, "AGENTS.md"), "# ours\n");
    const written = await scaffoldProject({
      dir,
      fallow: true,
      vscode: false,
      allowExisting: true,
    });
    assert(written.includes("fallow.toml"));
    assert(!written.includes("AGENTS.md"), "init keeps the project's own AGENTS.md");
    assertEquals(await Deno.readTextFile(join(dir, "AGENTS.md")), "# ours\n");
    assertEquals(await Deno.readTextFile(join(dir, "CLAUDE.md")), "@AGENTS.md\n");
    if (Deno.build.os !== "windows") {
      const mode = (await Deno.stat(join(dir, ".githooks", "pre-commit"))).mode!;
      assertEquals(mode & 0o111, 0o111, "the hook must be executable for git to run it");
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a scaffolded app serves its home page with the island server-rendered", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_scaffold_" });
  try {
    await scaffoldProject({ dir });
    // In-process, no build: the modules resolve `denext` through this test's import map.
    const client = createTestClient(await createTestApp(dir));
    const res = await client.get("/");
    assertEquals(res.status, 200);
    assertStringIncludes(res.text, "Hello from denext");
    // The island is server-rendered (its pre-hydration state), inside the server page.
    assertStringIncludes(res.text, "server-rendered (not yet hydrated)");
    assertStringIncludes(res.text, "Clicked 0 times");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a scaffolded app type-checks against the framework", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_scaffold_" });
  try {
    await scaffoldProject({ dir });
    // The generated deno.json points at the (unpublished) JSR package; rewrite its
    // imports to this repo's local files so `deno check` can resolve them.
    const repo = new URL("../../", import.meta.url); // import-map values must be URLs
    const denoJson = {
      compilerOptions: {
        jsx: "react-jsx",
        jsxImportSource: "denext",
        lib: ["deno.window", "deno.unstable", "dom", "dom.iterable", "dom.asynciterable"],
      },
      imports: {
        "denext": new URL("mod.ts", repo).href,
        "denext/jsx-runtime": new URL("src/jsx/jsx-runtime.ts", repo).href,
        "denext/jsx-dev-runtime": new URL("src/jsx/jsx-runtime.ts", repo).href,
        "denext/server": new URL("src/server/mod.ts", repo).href,
        "denext/client": new URL("src/client/mod.ts", repo).href,
      },
    };
    await Deno.writeTextFile(join(dir, "deno.json"), JSON.stringify(denoJson, null, 2));

    const out = await boundedOutput(Deno.execPath(), {
      args: [
        "check",
        "--config",
        join(dir, "deno.json"),
        join(dir, "app", "page.tsx"),
        join(dir, "app", "layout.tsx"),
        join(dir, "app", "counter.tsx"),
      ],
    });
    assertEquals(
      out.code,
      0,
      `generated app failed type-check:\n${new TextDecoder().decode(out.stderr)}`,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
