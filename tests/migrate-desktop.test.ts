// Tests for `denext migrate --from tauri` and `denext migrate --from electron`:
// Tauri v1 & v2 config + capabilities ACL parsing, Rust `#[tauri::command]` scanning,
// compat shims + `--codemod`, Electron `electron-builder.yml` / `forge.config.ts` +
// main/preload AST/pattern scanning (`BrowserWindow`, `Tray`, `Menu`, `autoUpdater`,
// `ipcMain`, `contextBridge`, `powerMonitor`, `nativeTheme`, native addons),
// scaffolded typed bridge/preload, and zero-write `--check --json` dry runs.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { dirname, join, relative } from "@std/path";
import {
  checkDesktopMigration,
  detectElectron,
  detectTauri,
  migrateProject,
} from "../src/build/migrate.ts";
import { checkMigration } from "../src/build/migrate-check.ts";

type Tree = Record<string, unknown>;

async function writeTree(root: string, files: Tree): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(
      path,
      typeof body === "string" ? body : JSON.stringify(body, null, 2),
    );
  }
}

async function tempDir(prefix: string): Promise<string> {
  return await Deno.realPath(await Deno.makeTempDir({ prefix }));
}

async function snapshotFiles(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    for await (const e of Deno.readDir(dir)) {
      const full = join(dir, e.name);
      const rel = relative(root, full).replaceAll("\\", "/");
      if (e.isDirectory) await walk(full);
      else if (e.isFile) out.set(rel, await Deno.readTextFile(full));
    }
  };
  await walk(root);
  return out;
}

const TAURI_V2_APP: Tree = {
  "package.json": {
    name: "acme-notes",
    version: "1.4.0",
    dependencies: {
      react: "^19.0.0",
      "react-dom": "^19.0.0",
      "@tauri-apps/api": "^2.2.0",
      "@tauri-apps/plugin-fs": "^2.2.0",
      "@tauri-apps/plugin-dialog": "^2.2.0",
      "@tauri-apps/plugin-os": "^2.2.0",
      "@tauri-apps/plugin-updater": "^2.2.0",
      "@tauri-apps/plugin-clipboard-manager": "^2.2.0",
      "@tauri-apps/plugin-notification": "^2.2.0",
      "@tauri-apps/plugin-opener": "^2.2.0",
    },
    devDependencies: {
      vite: "^6.0.0",
      "@tauri-apps/cli": "^2.2.0",
    },
  },
  "index.html":
    `<!doctype html><html><head><title>Acme Notes</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
  "src/main.tsx": `
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { platform } from "@tauri-apps/plugin-os";
import { check } from "@tauri-apps/plugin-updater";

export async function boot() {
  console.log(platform());
  await listen("sync", () => {});
  await check();
  return await invoke("load_notes", { limit: 10 });
}
`,
  "src-tauri/Cargo.toml": `[package]\nname = "acme-notes"\nversion = "1.4.0"\n`,
  "src-tauri/tauri.conf.json": {
    productName: "Acme Notes",
    version: "1.4.0",
    identifier: "com.acme.notes",
    build: {
      devUrl: "http://localhost:5173",
      frontendDist: "../dist",
    },
    app: {
      windows: [
        {
          label: "main",
          title: "Acme Notes",
          width: 1200,
          height: 800,
          minWidth: 640,
          minHeight: 480,
          resizable: true,
          titleBarStyle: "Overlay",
        },
        {
          label: "settings",
          title: "Settings",
          width: 500,
          height: 400,
        },
      ],
      trayIcon: {
        iconPath: "icons/tray.png",
        tooltip: "Acme Notes",
      },
    },
    bundle: {
      targets: ["dmg", "deb", "appimage", "msi"],
      publisher: "Acme Corp",
      shortDescription: "Fast local notes",
      icon: ["icons/icon.icns", "icons/icon.ico", "icons/128x128.png"],
    },
    plugins: {
      updater: {
        pubkey: "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWdu",
        endpoints: ["https://updates.acme.test/{{target}}/latest.json"],
      },
      "deep-link": {
        desktop: {
          schemes: ["acme-notes", "acmenote"],
        },
      },
    },
  },
  "src-tauri/capabilities/default.json": {
    identifier: "default",
    description: "Main window capabilities",
    windows: ["main"],
    permissions: [
      "core:default",
      "fs:allow-read-text-file",
      { identifier: "fs:allow-write-text-file", allow: [{ path: "$APPDATA/**" }] },
      "dialog:allow-open",
      "shell:allow-open",
      "clipboard-manager:allow-read-text",
      "notification:default",
      "updater:default",
      "os:default",
      "global-shortcut:allow-register",
      "autostart:allow-enable",
      "custom-plugin:allow-secret-thing",
    ],
  },
  "src-tauri/src/main.rs": `
mod commands;

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}!", name)
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![greet, commands::load_notes])
        .run(tauri::generate_context!())
        .expect("error");
}
`,
  "src-tauri/src/commands.rs": `
// #[tauri::command]
// fn commented_out() {}

#[tauri::command(rename_all = "snake_case")]
#[allow(dead_code)]
pub async fn load_notes(limit: u32) -> Result<Vec<String>, String> {
    Ok(vec![format!("limit={}", limit)])
}

#[tauri::command] pub fn save_note(body: String) -> bool { !body.is_empty() }
`,
};

Deno.test("migrate --from tauri (v2): auto-detects, parses config + ACLs + Rust commands, emits shims", async () => {
  const dir = await tempDir("denext_tauri_v2_");
  try {
    await writeTree(dir, TAURI_V2_APP);

    const detected = await detectTauri(dir);
    assert(detected !== null);
    assertEquals(detected.version, 2);
    assertEquals(detected.configPath, "src-tauri/tauri.conf.json");

    // Auto-detection (no --from required)
    const res = await migrateProject(dir);
    assert(res.tauri !== undefined);
    assertEquals(res.tauri.version, 2);
    assertEquals(res.tauri.productName, "Acme Notes");
    assertEquals(res.tauri.identifier, "com.acme.notes");
    assertEquals(res.tauri.devUrl, "http://localhost:5173");
    assertEquals(res.tauri.frontendDist, "../dist");

    // Capabilities ACL mapped cleanly
    assertEquals(res.tauri.capabilityFiles.length, 1);
    assert(res.tauri.capabilities.includes("fs"));
    assert(res.tauri.capabilities.includes("dialogs"));
    assert(res.tauri.capabilities.includes("shell"));
    assert(res.tauri.capabilities.includes("clipboard"));
    assert(res.tauri.capabilities.includes("notifications"));
    assert(res.tauri.capabilities.includes("updates"));
    assert(res.tauri.capabilities.includes("device"));
    assert(res.tauri.capabilities.includes("globalShortcuts"));
    assert(res.tauri.capabilities.includes("launchAtLogin"));
    assertEquals(res.tauri.capabilityFiles[0].unmappedPermissions, [
      "custom-plugin:allow-secret-thing",
    ]);

    // Rust #[tauri::command] scanner
    const cmdNames = res.tauri.rustCommands.map((c) => c.name).sort();
    assertEquals(cmdNames, ["greet", "load_notes", "save_note"]);
    const loadCmd = res.tauri.rustCommands.find((c) => c.name === "load_notes")!;
    assertEquals(loadCmd.file, "src-tauri/src/commands.rs");
    assertEquals(loadCmd.async, true);
    assertEquals(
      res.tauri.wontMigrate.filter((f) => f.item.includes("#[tauri::command]")).length,
      3,
    );

    // Generated denext.config.ts carries desktop config
    const configText = await Deno.readTextFile(join(dir, "denext.config.ts"));
    assertStringIncludes(configText, 'name: "Acme Notes"');
    assertStringIncludes(configText, 'identifier: "com.acme.notes"');
    assertStringIncludes(configText, 'deepLinks: ["acme-notes", "acmenote"]');
    assertStringIncludes(configText, "width: 1200");
    assertStringIncludes(configText, "height: 800");
    assertStringIncludes(configText, "minSize: {");
    assertStringIncludes(configText, 'titleBar: "hiddenInset"');
    assertStringIncludes(configText, 'icon: "/icons/tray.png"');
    assertStringIncludes(configText, 'publisher: "Acme Corp"');
    assertStringIncludes(
      configText,
      'manifestUrl: "https://updates.acme.test/{{target}}/latest.json"',
    );

    // Generated deno.json maps @tauri-apps/* shims and denext/desktop/*
    const denoJson = JSON.parse(await Deno.readTextFile(join(dir, "deno.json")));
    assertEquals(denoJson.imports["@tauri-apps/api/core"], "./desktop/tauri-compat/core.ts");
    assertEquals(denoJson.imports["@tauri-apps/api/window"], "./desktop/tauri-compat/window.ts");
    assertEquals(denoJson.imports["@tauri-apps/api/event"], "./desktop/tauri-compat/event.ts");
    assertEquals(denoJson.imports["@tauri-apps/api/path"], "./desktop/tauri-compat/path.ts");
    assertEquals(denoJson.imports["@tauri-apps/api/dpi"], "./desktop/tauri-compat/dpi.ts");
    assertEquals(denoJson.imports["@tauri-apps/plugin-fs"], "./desktop/tauri-compat/plugin-fs.ts");
    assertEquals(
      denoJson.imports["@tauri-apps/plugin-dialog"],
      "./desktop/tauri-compat/plugin-dialog.ts",
    );
    assertEquals(denoJson.imports["@tauri-apps/plugin-os"], "./desktop/tauri-compat/plugin-os.ts");
    assertEquals(
      denoJson.imports["@tauri-apps/plugin-updater"],
      "./desktop/tauri-compat/plugin-updater.ts",
    );
    assert(typeof denoJson.imports["denext/desktop/window"] === "string");
    assert(typeof denoJson.tasks.desktop === "string");

    // Compat shim files written to disk
    const coreShim = await Deno.readTextFile(join(dir, "desktop/tauri-compat/core.ts"));
    assertStringIncludes(coreShim, "export async function invoke");
    const winShim = await Deno.readTextFile(join(dir, "desktop/tauri-compat/window.ts"));
    assertStringIncludes(winShim, 'from "denext/desktop/window"');
    const desktopEntry = await Deno.readTextFile(join(dir, "desktop.ts"));
    assertStringIncludes(desktopEntry, "runDesktop");
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("migrate --from tauri --codemod: rewrites 1:1 imports to denext/desktop/* and keeps invoke on compat", async () => {
  const dir = await tempDir("denext_tauri_codemod_");
  try {
    await writeTree(dir, TAURI_V2_APP);
    const res = await migrateProject(dir, { from: "tauri", codemod: true });
    assert(res.tauri?.codemod !== undefined);
    assertEquals(res.tauri.codemod.totalRewrites, 3);
    assertEquals(res.tauri.codemod.files.length, 1);
    assertEquals(res.tauri.codemod.files[0].keptOnCompat, ["@tauri-apps/api/core"]);

    const mainTsx = await Deno.readTextFile(join(dir, "src/main.tsx"));
    assertStringIncludes(mainTsx, 'import { invoke } from "@tauri-apps/api/core";');
    assertStringIncludes(
      mainTsx,
      'import { onDesktopEvent as listen } from "denext/desktop/client";',
    );
    assertStringIncludes(mainTsx, 'import { desktopOs as platform } from "denext/desktop/client";');
    assertStringIncludes(
      mainTsx,
      'import { checkForAppUpdate as check } from "denext/desktop/updater";',
    );
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("migrate --from tauri (v1): parses legacy tauri.conf.json allowlist, windows and tray", async () => {
  const dir = await tempDir("denext_tauri_v1_");
  try {
    await writeTree(dir, {
      "package.json": {
        name: "legacy-tauri",
        dependencies: { react: "^18.2.0", "@tauri-apps/api": "^1.5.0" },
      },
      "tauri.conf.json": {
        package: { productName: "Legacy Desk", version: "0.9.0" },
        build: { devPath: "http://localhost:3000", distDir: "./dist" },
        tauri: {
          bundle: { identifier: "io.legacy.desk", targets: "all" },
          allowlist: {
            fs: { readFile: true },
            dialog: { all: true },
            clipboard: { writeText: true },
          },
          windows: [{ title: "Legacy Desk", width: 900, height: 600, decorations: false }],
          systemTray: { iconPath: "tray.png" },
          updater: { active: true, endpoints: ["https://legacy.test/update.json"] },
        },
      },
    });

    const detected = await detectTauri(dir);
    assertEquals(detected?.version, 1);
    const res = await migrateProject(dir, { from: "tauri" });
    assertEquals(res.tauri?.version, 1);
    assertEquals(res.tauri?.identifier, "io.legacy.desk");
    assert(res.tauri?.capabilities.includes("fs"));
    assert(res.tauri?.capabilities.includes("dialogs"));
    assert(res.tauri?.capabilities.includes("clipboard"));
    assert(res.tauri?.capabilities.includes("updates"));

    const configText = await Deno.readTextFile(join(dir, "denext.config.ts"));
    assertStringIncludes(configText, "frameless: true");
    assertStringIncludes(configText, 'identifier: "io.legacy.desk"');
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("migrate --from tauri --check --json: dry-run writes nothing to disk and reports changes + findings", async () => {
  const dir = await tempDir("denext_tauri_check_");
  try {
    await writeTree(dir, TAURI_V2_APP);
    const before = await snapshotFiles(dir);

    const report = await checkDesktopMigration(dir, { from: "tauri" });
    assertEquals(report.schema, "denext.migrate-check/1");
    assertEquals(report.source, "tauri");
    assertEquals(report.verdict, "review");
    assert(report.changes.some((c) => c.path === "denext.config.ts" && c.action === "create"));
    assert(report.changes.some((c) => c.path === "deno.json" && c.action === "create"));
    assert(report.changes.some((c) => c.path === "desktop/tauri-compat/core.ts"));
    assertEquals(report.wontMigrate.length, 3); // 3 Rust #[tauri::command] functions
    assert(report.review.length > 0);

    // Also verify standard checkMigration works cleanly without writing anything
    const stdReport = await checkMigration(dir, { from: "tauri" }, false);
    assertEquals(stdReport.schema, "denext.migrate-check/1");
    assert(stdReport.changes.some((c) => c.path === "denext.config.ts"));

    const after = await snapshotFiles(dir);
    assertEquals(after, before);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

const ELECTRON_APP: Tree = {
  "package.json": {
    name: "orbit-desk",
    productName: "Orbit Desk",
    version: "2.1.0",
    description: "Collaborative desktop workspace",
    main: "electron/main.ts",
    dependencies: {
      react: "^19.0.0",
      "react-dom": "^19.0.0",
      "electron-updater": "^6.3.0",
      "ffi-napi": "^4.0.3",
      "node-pty": "^1.0.0",
      keytar: "^7.9.0",
    },
    devDependencies: {
      electron: "^33.0.0",
      "electron-builder": "^25.1.0",
      vite: "^6.0.0",
    },
  },
  "vite.config.ts": `export default { plugins: [] };`,
  "index.html":
    `<!doctype html><html><head><title>Orbit Desk</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>`,
  "electron-builder.yml": `
appId: com.orbit.desk
productName: Orbit Desk
protocols:
  - name: Orbit URL
    schemes:
      - orbit
      - orbit-auth
mac:
  icon: build/icon.icns
  target:
    - dmg
    - pkg
win:
  icon: build/icon.ico
  target:
    - msi
linux:
  icon: build/icon.png
  target:
    - deb
    - AppImage
publish:
  provider: generic
  url: https://releases.orbit.test/desktop
`,
  "binding.gyp": `{ "targets": [{ "target_name": "native_audio" }] }`,
  "electron/main.ts": `
import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  ipcMain,
  dialog,
  shell,
  powerMonitor,
  nativeTheme,
} from "electron";
import { autoUpdater } from "electron-updater";
const audioAddon = require("./native_audio.node");

app.requestSingleInstanceLock();
app.setAsDefaultProtocolClient("orbit-extra");

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 800,
    minHeight: 600,
    title: "Orbit Desk",
    titleBarStyle: "hiddenInset",
    vibrancy: "under-window",
    webPreferences: {
      preload: "preload.js",
      nodeIntegration: true,
    },
  });

  const tray = new Tray("assets/tray.png");
  tray.setToolTip("Orbit Desk");
  Menu.setApplicationMenu(Menu.buildFromTemplate([]));

  autoUpdater.setFeedURL({ url: "https://releases.orbit.test/app-update.json" });

  powerMonitor.on("suspend", () => {});
  console.log(nativeTheme.shouldUseDarkColors);

  ipcMain.handle("app:get-version", () => app.getVersion());
  ipcMain.handle("fs:pick-project", () => dialog.showOpenDialog(win, {}));
  ipcMain.on("shell:open-docs", (_ev, url: string) => shell.openExternal(url));
  return audioAddon;
}
`,
  "electron/preload.ts": `
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("orbitAPI", {
  getVersion: () => ipcRenderer.invoke("app:get-version"),
  pickProject: () => ipcRenderer.invoke("fs:pick-project"),
  openDocs: (url: string) => ipcRenderer.send("shell:open-docs", url),
});
`,
};

Deno.test("migrate --from electron: auto-detects over vite.config, parses builder/main/preload, scaffolds bridge", async () => {
  const dir = await tempDir("denext_electron_");
  try {
    await writeTree(dir, ELECTRON_APP);

    const detected = await detectElectron(dir);
    assert(detected !== null);
    assertEquals(detected.tooling, "electron-builder");
    assertEquals(detected.builderConfigPath, "electron-builder.yml");

    // Auto-detection must pick Electron even though vite.config.ts is present
    const res = await migrateProject(dir);
    assert(res.electron !== undefined);
    assertEquals(res.electron.tooling, "electron-builder");
    assertEquals(res.electron.productName, "Orbit Desk");
    assertEquals(res.electron.identifier, "com.orbit.desk");

    // IPC channels & preload bridge discovered
    assertEquals(
      res.electron.ipcChannels.map((c) => c.channel),
      ["app:get-version", "fs:pick-project", "shell:open-docs"],
    );
    assertEquals(res.electron.preloadBridges.length, 1);
    assertEquals(res.electron.preloadBridges[0].apiKey, "orbitAPI");
    assertEquals(res.electron.bridgeExtensionWritten, true);
    assertEquals(res.electron.preloadWritten, true);

    // Electron APIs & native addons reported
    assert(res.electron.detectedApis.includes("BrowserWindow"));
    assert(res.electron.detectedApis.includes("Tray"));
    assert(res.electron.detectedApis.includes("Menu"));
    assert(res.electron.detectedApis.includes("autoUpdater"));
    assert(res.electron.detectedApis.includes("powerMonitor"));
    assert(res.electron.detectedApis.includes("nativeTheme"));
    assert(res.electron.nativeAddons.includes("ffi-napi"));
    assert(res.electron.nativeAddons.includes("binding.gyp"));
    assert(res.electron.nativeAddons.includes("./native_audio.node"));
    assert(res.electron.wontMigrate.some((f) => f.item.includes("ffi-napi")));
    assert(res.electron.wontMigrate.some((f) => f.item.includes("nodeIntegration")));
    assert(res.electron.review.some((f) => f.item.includes("powerMonitor")));
    assert(res.electron.review.some((f) => f.item.includes("nativeTheme")));

    // Capabilities mapped cleanly
    assert(res.electron.capabilities.includes("dialogs"));
    assert(res.electron.capabilities.includes("shell"));
    assert(res.electron.capabilities.includes("updates"));
    assert(res.electron.capabilities.includes("contextMenu"));
    assert(res.electron.capabilities.includes("pty")); // from node-pty
    assert(res.electron.capabilities.includes("secureStore")); // from keytar

    // Generated denext.config.ts carries desktop config
    const configText = await Deno.readTextFile(join(dir, "denext.config.ts"));
    assertStringIncludes(configText, 'name: "Orbit Desk"');
    assertStringIncludes(configText, 'identifier: "com.orbit.desk"');
    assertStringIncludes(configText, "singleInstance: true");
    assertStringIncludes(configText, 'deepLinks: ["orbit", "orbit-auth", "orbit-extra"]');
    assertStringIncludes(configText, "width: 1280");
    assertStringIncludes(configText, "height: 820");
    assertStringIncludes(configText, 'titleBar: "hiddenInset"');
    assertStringIncludes(configText, 'backdrop: "vibrancy"');
    assertStringIncludes(configText, 'preload: "./desktop/preload.ts"');
    assertStringIncludes(configText, 'extensions: ["./desktop/extensions/ipc-bridge.ts"]');
    assertStringIncludes(configText, 'manifestUrl: "https://releases.orbit.test/app-update.json"');

    // Scaffolded typed bridge & preload files
    const bridgeSrc = await Deno.readTextFile(join(dir, "desktop/extensions/ipc-bridge.ts"));
    assertStringIncludes(bridgeSrc, "defineDesktopExtension");
    assertStringIncludes(bridgeSrc, "appGetVersion:");
    assertStringIncludes(bridgeSrc, "fsPickProject:");
    assertStringIncludes(bridgeSrc, "shellOpenDocs:");

    const preloadSrc = await Deno.readTextFile(join(dir, "desktop/preload.ts"));
    assertStringIncludes(preloadSrc, 'desktopExtension<typeof ipcBridge>("ipcBridge")');
    assertStringIncludes(preloadSrc, '["orbitAPI"] = api');
    assertStringIncludes(preloadSrc, '"app:get-version"');
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("migrate --from electron (Electron Forge): parses forge.config.ts bundleId & makers", async () => {
  const dir = await tempDir("denext_electron_forge_");
  try {
    await writeTree(dir, {
      "package.json": {
        name: "forge-app",
        main: "main.js",
        devDependencies: {
          electron: "^32.0.0",
          "@electron-forge/cli": "^7.5.0",
        },
      },
      "forge.config.ts": `
export default {
  packagerConfig: {
    name: "Forge Studio",
    appBundleId: "dev.forge.studio",
  },
  makers: [
    { name: "@electron-forge/maker-dmg" },
    { name: "@electron-forge/maker-deb" },
    { name: "@electron-forge/maker-wix" },
  ],
};
`,
      "main.js":
        `const { BrowserWindow } = require("electron"); new BrowserWindow({ width: 1000, height: 700 });`,
    });

    const res = await migrateProject(dir, { from: "electron" });
    assertEquals(res.electron?.tooling, "electron-forge");
    assertEquals(res.electron?.identifier, "dev.forge.studio");
    assertEquals(res.electron?.productName, "Forge Studio");

    const configText = await Deno.readTextFile(join(dir, "denext.config.ts"));
    assertStringIncludes(configText, 'identifier: "dev.forge.studio"');
    assertStringIncludes(configText, 'macos: ["dmg"]');
    assertStringIncludes(configText, 'linux: ["deb"]');
    assertStringIncludes(configText, 'windows: ["msi"]');
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

Deno.test("migrate --from electron --check --json: dry-run writes nothing to disk and reports bridge + addons", async () => {
  const dir = await tempDir("denext_electron_check_");
  try {
    await writeTree(dir, ELECTRON_APP);
    const before = await snapshotFiles(dir);

    const report = await checkDesktopMigration(dir, { from: "electron" });
    assertEquals(report.schema, "denext.migrate-check/1");
    assertEquals(report.source, "electron");
    assertEquals(report.verdict, "review");
    assert(report.changes.some((c) => c.path === "denext.config.ts" && c.action === "create"));
    assert(
      report.changes.some((c) =>
        c.path === "desktop/extensions/ipc-bridge.ts" && c.action === "create"
      ),
    );
    assert(report.changes.some((c) => c.path === "desktop/preload.ts" && c.action === "create"));
    assert(report.wontMigrate.some((f) => f.item.includes("ffi-napi")));
    assert(report.wontMigrate.some((f) => f.item.includes("binding.gyp")));
    assert(report.review.some((f) => f.item.includes("powerMonitor")));

    // Standard checkMigration also succeeds with zero writes
    const stdReport = await checkMigration(dir, { from: "electron" }, false);
    assertEquals(stdReport.schema, "denext.migrate-check/1");
    assert(stdReport.changes.some((c) => c.path === "desktop/preload.ts"));

    const after = await snapshotFiles(dir);
    assertEquals(after, before);
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});
