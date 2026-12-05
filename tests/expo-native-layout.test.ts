// Expo coexistence (src/build/expo-native-layout.ts): an Expo app that keeps its own `ios/` /
// `android/` (expo prebuild, the bare workflow, EAS, the dev client) gets its Capacitor shell under
// `capacitor/` from `denext migrate --from expo`, and every denext mobile command then works there
// while Expo's folders stay untouched. Without those signs the shell stays at Capacitor's defaults.

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { dirname, join } from "@std/path";
import {
  capacitorDirsUnder,
  describeNativeLayout,
  expoNativeFolders,
  expoNativeUsage,
  isCapacitorNativeProject,
  nonCapacitorNativeFolders,
  normalizeCapacitorDir,
  sharedNativeFolders,
} from "../src/build/expo-native-layout.ts";
import { loadNativeDirs } from "../src/build/capacitor-native-dirs.ts";
import { capacitorConfigSource } from "../src/build/expo-migrate.ts";
import { migrateProject } from "../src/build/migrate.ts";
import { checkMigration } from "../src/build/migrate-check.ts";
import { addMobileCapabilities, type CommandRunner } from "../src/build/mobile-capabilities.ts";
import { planMobileBuild } from "../src/build/mobile-build.ts";
import { formatMobileDoctor, runMobileDoctor } from "../src/build/mobile-doctor.ts";
import { staleNativeTemplates } from "../src/build/native-template-status.ts";
import { migrateCommand } from "../src/cli/commands/migrate.ts";
import { capture, makeCtx } from "./_cli-coverage-helpers.ts";

const PBXPROJ = await Deno.readTextFile(
  new URL("./fixtures/capacitor8/project.pbxproj", import.meta.url),
);

const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDisplayName</key>
	<string>App</string>
</dict>
</plist>
`;

const GRADLE = `android {
    namespace = "dev.simple.app"
    defaultConfig {
        applicationId "dev.simple.app"
        versionCode 3
        versionName "2.0"
    }
}
`;

/** Expo's prebuild output: a Podfile and an app-named Xcode project, React Native's Gradle. */
const EXPO_NATIVE: Record<string, string> = {
  "ios/Podfile": "require_relative '../node_modules/expo/scripts/autolinking'\nuse_expo_modules!\n",
  "ios/Simple.xcodeproj/project.pbxproj": "// Expo's own project\n",
  "ios/Simple/Info.plist": "<plist><dict/></plist>\n",
  "android/settings.gradle": "apply from: '../node_modules/react-native/...'\nuseExpoModules()\n",
  "android/app/build.gradle": "// Expo's own app module\n",
};

const APP: Record<string, unknown> = {
  "package.json": {
    name: "simple",
    dependencies: { expo: "~57.0.18", react: "19.2.3", "react-native": "0.86.3" },
  },
  "App.tsx": "export default function App() { return null; }\n",
  "app.json": {
    expo: { name: "Simple", slug: "simple", ios: { bundleIdentifier: "dev.simple.app" } },
  },
};

async function writeTree(root: string, files: Record<string, unknown>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, typeof body === "string" ? body : JSON.stringify(body));
  }
}

async function withApp(
  files: Record<string, unknown>,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_expo_layout_" }));
  try {
    await writeTree(dir, files);
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** Every file under `dir`/`sub` with its contents, to show a folder was left as it was. */
async function snapshot(dir: string, sub: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (rel: string) => {
    for await (const e of Deno.readDir(join(dir, rel))) {
      const path = `${rel}/${e.name}`;
      if (e.isDirectory) await walk(path);
      else out[path] = await Deno.readTextFile(join(dir, path));
    }
  };
  await walk(sub);
  return out;
}

const noRun: CommandRunner = () => Promise.resolve({ code: 0 });

const migrate = (dir: string, extra: Parameters<typeof migrateProject>[1] = {}) =>
  migrateProject(dir, { from: "expo", denextLocalPath: Deno.cwd(), ...extra });

Deno.test("expo layout: Expo's prebuild folders are told from Capacitor's", async () => {
  await withApp({ ...APP, ...EXPO_NATIVE }, async (dir) => {
    assertEquals(await expoNativeFolders(dir), ["ios", "android"]);
    assertFalse(await isCapacitorNativeProject(dir, "ios"));
    assertFalse(await isCapacitorNativeProject(dir, "android"));
  });
  await withApp({
    ...APP,
    "ios/App/App/Info.plist": INFO_PLIST,
    "android/capacitor.settings.gradle": "include ':capacitor-android'\n",
  }, async (dir) => {
    assert(await isCapacitorNativeProject(dir, "ios"));
    assert(await isCapacitorNativeProject(dir, "android"));
    assertEquals(await nonCapacitorNativeFolders(dir), []);
    assertEquals(await expoNativeFolders(dir), []);
    const usage = await expoNativeUsage(dir, {});
    assertEquals(usage.capacitorAtDefaults, true);
  });
  // A bare folder with neither project: migrate leaves it alone, the doctor does not call it Expo's.
  await withApp({ ...APP, "ios/notes.txt": "x" }, async (dir) => {
    assertEquals(await nonCapacitorNativeFolders(dir), ["ios"]);
    assertEquals(await expoNativeFolders(dir), []);
  });
});

Deno.test("expo layout: the usage signals, the --capacitor-dir value, overlaps and the summary", async () => {
  await withApp({ ...APP, "eas.json": "{}" }, async (dir) => {
    const usage = await expoNativeUsage(dir, { "expo-dev-client": "1" });
    assertEquals(usage.folders, []);
    assertEquals(usage.signals, ["eas.json", "expo-dev-client"]);
  });
  assertEquals(normalizeCapacitorDir("./native\\shell/"), "native/shell");
  for (const bad of ["/abs", "C:/x", "../up", "a/../../b", ".", "", "ios", "android/shell"]) {
    assertThrows(() => normalizeCapacitorDir(bad), Error, "--capacitor-dir", bad);
  }
  assertEquals(capacitorDirsUnder("capacitor"), {
    ios: "capacitor/ios",
    android: "capacitor/android",
  });
  assertEquals(sharedNativeFolders(["ios", "android"], capacitorDirsUnder("capacitor")), []);
  assertEquals(sharedNativeFolders(["ios", "android"], { ios: "ios", android: "shell/android" }), [
    "ios",
  ]);
  assertEquals(sharedNativeFolders(["android"], { ios: "x/ios", android: "android/cap" }), [
    "android",
  ]);
  assertEquals(
    describeNativeLayout(["ios", "android"], capacitorDirsUnder("capacitor")),
    "Expo native projects at ios/ and android/ · Capacitor shell at capacitor/ios/ and " +
      "capacitor/android/",
  );
  assertEquals(
    describeNativeLayout([], { ios: "ios", android: "android" }),
    "Capacitor shell at ios/ and android/",
  );
});

Deno.test("expo layout: the generated capacitor.config.ts names the folders, merged with the colours", () => {
  const source = capacitorConfigSource(
    "// generated",
    { appId: "dev.simple.app", appName: "Simple", placeholderId: false },
    undefined,
    { ios: { backgroundColor: "#000000" }, plugins: { SplashScreen: { launchAutoHide: false } } },
    capacitorDirsUnder("capacitor"),
  );
  assertStringIncludes(source, "Expo keeps ios/ and android/");
  assertStringIncludes(
    source,
    '  ios: {\n    path: "capacitor/ios",\n    backgroundColor: "#000000",\n  },\n',
  );
  assertStringIncludes(source, '  android: {\n    path: "capacitor/android",\n  },\n');
  assertEquals(source.match(/\bios:/g)?.length, 1, "one ios section");
  assertStringIncludes(source, "plugins: {");
  // Without the folders, nothing changes.
  assertFalse(
    capacitorConfigSource("// g", { appId: "a.b", appName: "A", placeholderId: false }).includes(
      "path:",
    ),
  );
});

Deno.test("migrate --from expo: an app with ios/ and android/ gets its shell under capacitor/", async () => {
  await withApp({ ...APP, ...EXPO_NATIVE }, async (dir) => {
    const before = { ...await snapshot(dir, "ios"), ...await snapshot(dir, "android") };
    const r = await migrate(dir);
    const e = r.expo!;
    assertEquals(e.prebuildFolders, ["ios", "android"]);
    assertEquals(e.nativeLayout, {
      capacitor: { ios: "capacitor/ios", android: "capacitor/android" },
      signals: ["ios/", "android/"],
      shared: [],
    });
    assertEquals(await loadNativeDirs(dir), { ios: "capacitor/ios", android: "capacitor/android" });
    const gitignore = await Deno.readTextFile(join(dir, ".gitignore"));
    assertStringIncludes(gitignore, "capacitor/ios/App/App/public/");
    assertStringIncludes(gitignore, "capacitor/android/app/build/");
    assertFalse(gitignore.includes("\nios/App/App/public/"), gitignore);
    assertEquals({ ...await snapshot(dir, "ios"), ...await snapshot(dir, "android") }, before);

    // Nothing asks to move Expo's folders; the check report has nothing to review for them.
    const check = await checkMigration(dir, { from: "expo", denextLocalPath: Deno.cwd() });
    for (const f of [...check.review, ...check.wontMigrate]) {
      assertFalse(/move .*aside/.test(f.reason), f.reason);
      assertFalse(f.item === "ios/" || f.item === "android/", f.item);
    }
  });
});

Deno.test("migrate --from expo: eas.json or expo-dev-client alone moves the shell too", async () => {
  await withApp({ ...APP, "eas.json": "{}" }, async (dir) => {
    const r = await migrate(dir);
    assertEquals(r.expo!.nativeLayout.capacitor.ios, "capacitor/ios");
    assertEquals(r.expo!.nativeLayout.signals, ["eas.json"]);
  });
  await withApp({
    ...APP,
    "package.json": {
      name: "simple",
      dependencies: { expo: "1", react: "19.2.3" },
      devDependencies: { "expo-dev-client": "1" },
    },
  }, async (dir) => {
    const r = await migrate(dir);
    assertEquals(r.expo!.nativeLayout.capacitor.android, "capacitor/android");
  });
});

Deno.test("migrate --from expo: without Expo's native tooling the shell stays at ios/ and android/", async () => {
  await withApp(APP, async (dir) => {
    const r = await migrate(dir);
    assertEquals(r.expo!.prebuildFolders, []);
    assertEquals(r.expo!.nativeLayout, {
      capacitor: { ios: "ios", android: "android" },
      signals: [],
      shared: [],
    });
    assertFalse((await Deno.readTextFile(join(dir, "capacitor.config.ts"))).includes("path:"));
  });
  // A shell an earlier migration added at ios/ stays there, even with eas.json.
  await withApp({ ...APP, "eas.json": "{}", "ios/App/App/Info.plist": INFO_PLIST }, async (dir) => {
    const r = await migrate(dir);
    assertEquals(r.expo!.nativeLayout.capacitor, { ios: "ios", android: "android" });
  });
});

Deno.test("migrate --from expo --capacitor-dir: the shell goes where asked; bad values refused", async () => {
  await withApp(APP, async (dir) => {
    const r = await migrate(dir, { capacitorDir: "./native/" });
    assertEquals(r.expo!.nativeLayout.capacitor, { ios: "native/ios", android: "native/android" });
    const check = await checkMigration(dir, { from: "expo", capacitorDir: "native" });
    assertStringIncludes(check.command, "--capacitor-dir native");
  });
  await withApp(APP, async (dir) => {
    await assertRejects(() => migrate(dir, { capacitorDir: "ios" }), Error, "--capacitor-dir");
    await assertRejects(() => migrate(dir, { capacitorDir: "../x" }), Error, "--capacitor-dir");
  });
  await withApp({
    "package.json": { name: "vite-app", dependencies: { react: "19.2.3", vite: "6" } },
    "index.html": '<div id="root"></div><script type="module" src="/src/main.tsx"></script>',
    "src/main.tsx": "export {};\n",
  }, async (dir) => {
    await assertRejects(
      () => migrateProject(dir, { capacitorDir: "native", denextLocalPath: Deno.cwd() }),
      Error,
      "not an Expo app",
    );
  });
});

Deno.test("migrate --from expo: a kept Capacitor config on Expo's ios/ is a review item", async () => {
  await withApp({
    ...APP,
    ...EXPO_NATIVE,
    "capacitor.config.ts":
      'export default { appId: "dev.simple.app", appName: "Simple", webDir: "out" };\n',
  }, async (dir) => {
    const r = await migrate(dir);
    assertEquals(r.expo!.capacitor.configWritten, false);
    assertEquals(r.expo!.nativeLayout.shared, ["ios", "android"]);
    const check = await checkMigration(dir, { from: "expo", denextLocalPath: Deno.cwd() });
    const items = check.review.filter((f) => f.item === "ios/" || f.item === "android/");
    assertEquals(items.length, 2);
    assertStringIncludes(items[0].reason, "capacitor/ios");
  });
});

Deno.test("migrate CLI: the Expo report names who owns the native folders", async () => {
  await withApp({ ...APP, ...EXPO_NATIVE }, async (dir) => {
    const cap = capture();
    try {
      await migrateCommand.run(makeCtx({
        positionals: [dir],
        flags: { from: "expo", "denext-local-path": Deno.cwd() },
      }));
    } finally {
      cap.restore();
    }
    const out = cap.logs.join("\n");
    assertStringIncludes(
      out,
      "native folders: Expo native projects at ios/ and android/ · Capacitor shell at " +
        "capacitor/ios/ and capacitor/android/",
    );
    assertStringIncludes(out, "stay Expo's");
    assertFalse(out.includes("move them aside"), out);
  });
});

/** A migrated Expo app with its shell added under capacitor/ (what `npx cap add` writes). */
async function withShell(fn: (dir: string) => Promise<void>): Promise<void> {
  await withApp({ ...APP, ...EXPO_NATIVE }, async (dir) => {
    await migrate(dir);
    await writeTree(dir, {
      "node_modules/@capacitor/core/package.json": { version: "8.5.2" },
      "node_modules/@capacitor/cli/package.json": { version: "8.5.2" },
      "out/index.html": "<!doctype html>\n",
      "capacitor/ios/App/App/Info.plist": INFO_PLIST,
      "capacitor/ios/App/App.xcodeproj/project.pbxproj": PBXPROJ,
      "capacitor/android/capacitor.settings.gradle": "include ':capacitor-android'\n",
      "capacitor/android/app/src/main/AndroidManifest.xml":
        '<manifest xmlns:android="http://schemas.android.com/apk/res/android">\n' +
        "    <application></application>\n</manifest>\n",
      "capacitor/android/app/build.gradle": GRADLE,
    });
    await fn(dir);
  });
}

Deno.test("expo layout: mobile add edits the shell under capacitor/, never Expo's ios/", async () => {
  await withShell(async (dir) => {
    const expo = { ...await snapshot(dir, "ios"), ...await snapshot(dir, "android") };
    const report = await addMobileCapabilities({ capabilities: ["barcode"], cwd: dir, run: noRun });
    assert(
      report.written.includes("capacitor/ios/App/App/Info.plist"),
      report.written.join(", "),
    );
    assertStringIncludes(
      await Deno.readTextFile(join(dir, "capacitor/ios/App/App/Info.plist")),
      "<key>NSCameraUsageDescription</key>",
    );
    assertEquals({ ...await snapshot(dir, "ios"), ...await snapshot(dir, "android") }, expo);
  });
});

Deno.test("expo layout: mobile build runs Gradle in capacitor/android", async () => {
  await withShell(async (dir) => {
    const plan = await planMobileBuild({
      root: dir,
      appDir: dir,
      platform: "android",
      cli: ["run", "-A", "cli.ts"],
      deno: "deno",
      skipExport: true,
    });
    assertEquals(plan.version, "2.0");
    const gradle = plan.commands.at(-1)!;
    assertEquals(gradle.cwd, join(dir, "capacitor/android"));
    // `cap sync` runs at the project root, where Capacitor reads ios.path / android.path itself.
    for (const c of plan.commands.filter((c) => c.args?.includes("sync"))) {
      assertEquals(c.cwd ?? dir, dir);
    }
  });
});

Deno.test("expo layout: mobile doctor reports the layout, and refuses a shared folder", async () => {
  await withShell(async (dir) => {
    const report = await runMobileDoctor({ root: dir, profile: "release" });
    assertEquals(
      report.layout,
      "Expo native projects at ios/ and android/ · Capacitor shell at capacitor/ios/ and " +
        "capacitor/android/",
    );
    assert(report.checks.includes("native-layout"));
    assertEquals(report.findings.filter((f) => f.check === "native-layout"), []);
    assertStringIncludes(formatMobileDoctor(report), "native folders: Expo native projects");

    // Point the shell back at Expo's folders: an error naming the real paths.
    await Deno.remove(join(dir, "capacitor.config.ts"));
    await Deno.writeTextFile(
      join(dir, "capacitor.config.json"),
      JSON.stringify({
        appId: "dev.simple.app",
        webDir: "out",
        android: { path: "capacitor/android" },
      }),
    );
    const shared = await runMobileDoctor({ root: dir, profile: "store" });
    const found = shared.findings.filter((f) => f.check === "native-layout");
    assertEquals(found.length, 1);
    assertEquals(found[0].level, "error");
    assert(found[0].message.startsWith("ios/ is Expo's native project"), found[0].message);
    assertStringIncludes(found[0].fix, 'ios: { path: "capacitor/ios" }');
  });
});

Deno.test("expo layout: denext upgrade's template scan reads the shell under capacitor/", async () => {
  await withShell(async (dir) => {
    const marker = "// denext-ota-template: 1 sha256=0\n";
    await writeTree(dir, {
      "capacitor/ios/App/App/DenextOtaStore.swift": marker,
      // Expo's own folder is not the shell: a marker there is not denext's to report.
      "ios/Simple/DenextOtaStore.swift": marker,
    });
    const stale = await staleNativeTemplates(dir);
    assertEquals(stale.map((s) => [s.family, s.files]), [
      ["ota", ["capacitor/ios/App/App/DenextOtaStore.swift"]],
    ]);
  });
});
