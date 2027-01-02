import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { encodeHex } from "@std/encoding/hex";
import { join, toFileUrl } from "@std/path";
import { validateDenextConfig } from "../src/server/config-validate.ts";
import {
  crossHostBackendRename,
  type DesktopRuntimePin,
  desktopRuntimeVariant,
  ensureDesktopRuntime,
  laufeyWebviewArchiveName,
  projectDesktopLinuxGtk,
  resolveDesktopRuntimeEnv,
} from "../src/build/desktop-runtime.ts";
import {
  debControl,
  linuxHostLibraries,
  packageMetaFrom,
  rpmSpec,
} from "../src/build/desktop-installers.ts";
import { appImageRequires } from "../src/build/desktop-appimage.ts";
import { desktopWindowsTargetNote } from "../src/build/desktop-package-pure.ts";
import { inspectRendererPlan } from "../src/build/desktop-inspect-renderer.ts";
import { appUpdatePlatformKey, isAppUpdatePlatform } from "../src/build/app-update.ts";
import {
  bundleDesktopExecutables,
  desktopBundledExecutableTable,
  desktopLibrariesDoctorFindings,
} from "../src/build/desktop-bundle-libraries.ts";
import { pinFromRelease } from "../scripts/desktop-pin-runtime.ts";
import { Platform } from "@denext/react-native";

const LINUX_X64 = "x86_64-unknown-linux-gnu";
const MAC_ARM64 = "aarch64-apple-darwin";
const WIN_X64 = "x86_64-pc-windows-msvc";

/** Build a tiny valid tar.gz containing `libdenort.so` and `laufey/webview/build/laufey_webview`. */
async function fakeLinuxWebviewArchive(markerText: string): Promise<Uint8Array> {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(join(dir, "libdenort.so"), "denort");
    await Deno.mkdir(join(dir, "laufey", "webview", "build"), { recursive: true });
    await Deno.writeTextFile(join(dir, "laufey", "webview", "build", "laufey_webview"), markerText);
    const out = join(dir, "rt.tar.gz");
    const res = await new Deno.Command("tar", {
      args: ["-czf", out, "-C", dir, "libdenort.so", "laufey"],
    }).output();
    if (!res.success) throw new Error("tar failed");
    return await Deno.readFile(out);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return encodeHex(new Uint8Array(digest));
}

// ---------------------------------------------------------------------------------------------
// Deliverable 1: Laufey GTK 4 opt-in packager wiring
// ---------------------------------------------------------------------------------------------

Deno.test("desktop.linux.gtk: config validation accepts 3 / 4 and rejects invalid values", () => {
  validateDenextConfig({ desktop: { linux: { gtk: 3 } } });
  validateDenextConfig({ desktop: { linux: { gtk: 4 } } });
  let err3: unknown;
  try {
    validateDenextConfig({ desktop: { linux: { gtk: 2 as 3 } } });
  } catch (e) {
    err3 = e;
  }
  assert(err3 instanceof Error && err3.message.includes("desktop.linux.gtk"));
  let errStr: unknown;
  try {
    validateDenextConfig({ desktop: { linux: { gtk: "4" as unknown as 4 } } });
  } catch (e) {
    errStr = e;
  }
  assert(errStr instanceof Error && errStr.message.includes("desktop.linux.gtk"));
});

Deno.test("laufeyWebviewArchiveName and desktopRuntimeVariant select GTK 3 (default) vs GTK 4", () => {
  assertEquals(laufeyWebviewArchiveName(LINUX_X64), `laufey-webview-${LINUX_X64}.tar.gz`);
  assertEquals(laufeyWebviewArchiveName(LINUX_X64, 3), `laufey-webview-${LINUX_X64}.tar.gz`);
  assertEquals(laufeyWebviewArchiveName(LINUX_X64, 4), `laufey-webview-${LINUX_X64}-gtk4.tar.gz`);
  assertEquals(laufeyWebviewArchiveName(MAC_ARM64, 4), `laufey-webview-${MAC_ARM64}.tar.gz`);
  assertEquals(laufeyWebviewArchiveName(WIN_X64, 4), `laufey-webview-${WIN_X64}.zip`);

  assertEquals(desktopRuntimeVariant(LINUX_X64, "webview"), "webview");
  assertEquals(desktopRuntimeVariant(LINUX_X64, "webview", 3), "webview");
  assertEquals(desktopRuntimeVariant(LINUX_X64, "webview", 4), "webview-gtk4");
  assertEquals(desktopRuntimeVariant(LINUX_X64, "cef", 4), "cef");
  assertEquals(desktopRuntimeVariant(LINUX_X64, "gpui", 4), "gpui");
  assertEquals(desktopRuntimeVariant(MAC_ARM64, "webview", 4), "webview");
});

Deno.test("ensureDesktopRuntime + resolveDesktopRuntimeEnv select & verify GTK 3 and GTK 4 artifacts", async () => {
  const gtk3Bytes = await fakeLinuxWebviewArchive("gtk3-binary");
  const gtk4Bytes = await fakeLinuxWebviewArchive("gtk4-binary");
  const gtk3Hash = await sha256Hex(gtk3Bytes);
  const gtk4Hash = await sha256Hex(gtk4Bytes);

  const pin: DesktopRuntimePin = {
    schema: 1,
    version: "3.0.0-denext.99",
    tag: "denext-runtime-v3.0.0-denext.99",
    repository: "https://github.com/Brainwires/deno",
    deno: "2.9.8",
    denoSha: "a".repeat(40),
    laufeySha: "b".repeat(40),
    laufeyApiVersion: 73,
    targets: {
      [LINUX_X64]: {
        runtimeLib: "libdenort.so",
        webview: {
          file: `deno-desktop-runtime-3.0.0-denext.99-${LINUX_X64}-webview.tar.gz`,
          url:
            `https://example.test/deno-desktop-runtime-3.0.0-denext.99-${LINUX_X64}-webview.tar.gz`,
          sha256: gtk3Hash,
          size: gtk3Bytes.length,
          format: "tar.gz",
        },
        "webview-gtk4": {
          file: `deno-desktop-runtime-3.0.0-denext.99-${LINUX_X64}-webview-gtk4.tar.gz`,
          url:
            `https://example.test/deno-desktop-runtime-3.0.0-denext.99-${LINUX_X64}-webview-gtk4.tar.gz`,
          sha256: gtk4Hash,
          size: gtk4Bytes.length,
          format: "tar.gz",
        },
      },
    },
  };

  const cacheRoot = await Deno.makeTempDir();
  const projectDir = await Deno.makeTempDir();
  const fetched: string[] = [];
  const fakeFetch: typeof fetch = (input) => {
    const url = String(input);
    fetched.push(url);
    const body = url.includes("-webview-gtk4.") ? gtk4Bytes : gtk3Bytes;
    return Promise.resolve(new Response(body as BodyInit, { status: 200 }));
  };

  try {
    // GTK 3 (default)
    const env3 = await resolveDesktopRuntimeEnv({
      projectDir,
      target: LINUX_X64,
      config: { desktop: { linux: { gtk: 3 } } },
      pin,
      cacheRoot,
      env: (k) => k === "DENEXT_DESKTOP_RUNTIME_ATTEST" ? "0" : undefined,
      denoVersion: () => Promise.resolve({ deno: "2.9.8", denext: "3.0.0-denext.99" }),
      fetch: fakeFetch,
      log: () => {},
      hostOs: "linux",
    });
    assertStringIncludes(
      env3.env.LAUFEY_DEV_DIR.replaceAll("\\", "/"),
      `${LINUX_X64}-webview/laufey`,
    );
    assertEquals(
      await Deno.readTextFile(join(env3.env.LAUFEY_DEV_DIR, "webview", "build", "laufey_webview")),
      "gtk3-binary",
    );

    // GTK 4 opt-in
    const env4 = await resolveDesktopRuntimeEnv({
      projectDir,
      target: LINUX_X64,
      config: { desktop: { linux: { gtk: 4 } } },
      pin,
      cacheRoot,
      env: (k) => k === "DENEXT_DESKTOP_RUNTIME_ATTEST" ? "0" : undefined,
      denoVersion: () => Promise.resolve({ deno: "2.9.8", denext: "3.0.0-denext.99" }),
      fetch: fakeFetch,
      log: () => {},
      hostOs: "linux",
    });
    assertStringIncludes(
      env4.env.LAUFEY_DEV_DIR.replaceAll("\\", "/"),
      `${LINUX_X64}-webview-gtk4/laufey`,
    );
    assertEquals(
      await Deno.readTextFile(join(env4.env.LAUFEY_DEV_DIR, "webview", "build", "laufey_webview")),
      "gtk4-binary",
    );
    assertEquals(fetched.length, 2);

    // Tampered GTK 4 digest fails verification.
    const badCache = await Deno.makeTempDir();
    try {
      await assertRejects(
        () =>
          ensureDesktopRuntime({
            target: LINUX_X64,
            backend: "webview",
            linuxGtk: 4,
            pin,
            cacheRoot: badCache,
            fetch: () => Promise.resolve(new Response(gtk3Bytes as BodyInit, { status: 200 })),
            log: () => {},
            host: { os: "linux", libc: { kind: "glibc", version: "2.39" } },
          }),
        Error,
      );
    } finally {
      await Deno.remove(badCache, { recursive: true });
    }

    // Pin without webview-gtk4 gives an actionable message.
    const pinNoGtk4: DesktopRuntimePin = {
      ...pin,
      targets: {
        [LINUX_X64]: {
          runtimeLib: "libdenort.so",
          webview: pin.targets[LINUX_X64].webview,
        },
      },
    };
    await assertRejects(
      () =>
        ensureDesktopRuntime({
          target: LINUX_X64,
          backend: "webview",
          linuxGtk: 4,
          pin: pinNoGtk4,
          cacheRoot,
          fetch: fakeFetch,
          log: () => {},
        }),
      Error,
      "GTK 4 (webview-gtk4)",
    );

    assertEquals(await projectDesktopLinuxGtk(projectDir, { config: {} }), 3);
    assertEquals(
      await projectDesktopLinuxGtk(projectDir, { config: { desktop: { linux: { gtk: 4 } } } }),
      4,
    );
  } finally {
    await Deno.remove(cacheRoot, { recursive: true });
    await Deno.remove(projectDir, { recursive: true });
  }
});

Deno.test("Linux installers & AppImage use WebKitGTK 4.1/GTK 3 by default and WebKitGTK 6.0/GTK 4 with gtk: 4", () => {
  const meta3 = packageMetaFrom({}, { desktop: { linux: { gtk: 3 } } }, "App", undefined, "linux");
  const meta4 = packageMetaFrom({}, { desktop: { linux: { gtk: 4 } } }, "App", undefined, "linux");
  assertEquals(linuxHostLibraries(meta3), ["libwebkit2gtk-4.1.so.0", "libgtk-3.so.0"]);
  assertEquals(linuxHostLibraries(meta4), ["libwebkitgtk-6.0.so.4", "libgtk-4.so.1"]);
  assertEquals(appImageRequires(meta4), ["libwebkitgtk-6.0.so.4", "libgtk-4.so.1"]);

  const deb4 = debControl(meta4, "x86_64", 1024);
  assertStringIncludes(deb4, "libwebkitgtk-6.0-4");
  assertStringIncludes(deb4, "libgtk-4-1");
  assertStringIncludes(deb4, "libgtk4-layer-shell0");

  const rpm4 = rpmSpec(meta4, "/tmp/stage", []);
  assertStringIncludes(rpm4, "Requires: libwebkitgtk-6.0.so.4()(64bit)");
  assertStringIncludes(rpm4, "Requires: libgtk-4.so.1()(64bit)");
  assertStringIncludes(rpm4, "Recommends: libgtk4-layer-shell.so.0()(64bit)");
});

// ---------------------------------------------------------------------------------------------
// Deliverable 2d: bundleDesktopExecutables end-to-end
// ---------------------------------------------------------------------------------------------

Deno.test("bundleDesktopExecutables copies executables into OS bundle dirs and writes runtime table", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(join(root, "scripts"), { recursive: true });
    await Deno.mkdir(join(root, "bin", WIN_X64), { recursive: true });
    await Deno.mkdir(join(root, "bin", LINUX_X64), { recursive: true });
    await Deno.writeTextFile(join(root, "bin", WIN_X64, "agent.exe"), "MZ");
    await Deno.writeTextFile(join(root, "bin", LINUX_X64, "agent"), "#!/bin/sh\n");
    await Deno.writeTextFile(
      join(root, "denext.config.ts"),
      `export default { desktop: { bundle: { executables: ["bin/{target}/agent{exe}", { path: "bin/{target}/opt{exe}", optional: true }] } } };\n`,
    );

    const entryUrl = toFileUrl(join(root, "scripts", "package.ts")).href;
    const winBundle = join(root, "dist", "App-win");
    const linBundle = join(root, "dist", "App-linux");
    await Deno.mkdir(winBundle, { recursive: true });
    await Deno.mkdir(linBundle, { recursive: true });

    const winRes = await bundleDesktopExecutables(
      entryUrl,
      "windows",
      winBundle,
      WIN_X64,
      () => {},
    );
    assertEquals(winRes.copied, [join(winBundle, "agent.exe")]);
    assertEquals(winRes.skipped.length, 1);

    const linRes = await bundleDesktopExecutables(
      entryUrl,
      "linux",
      linBundle,
      LINUX_X64,
      () => {},
    );
    assertEquals(linRes.copied, [join(linBundle, "bin", "agent")]);
    if (Deno.build.os !== "windows") {
      const mode = (await Deno.stat(join(linBundle, "bin", "agent"))).mode ?? 0;
      assert((mode & 0o111) !== 0, "POSIX bundled executable must have execute bits set");
    }

    // Refuses overwriting existing bundle file
    await assertRejects(
      () => bundleDesktopExecutables(entryUrl, "windows", winBundle, WIN_X64, () => {}),
      Error,
      "already has",
    );

    // Table builder + doctor finding for missing required executable
    const cfg = { desktop: { bundle: { executables: ["bin/{target}/agent{exe}"] } } };
    const table = await desktopBundledExecutableTable(root, cfg);
    assertEquals(table?.targets["windows-x64"], { agent: `bin/${WIN_X64}/agent.exe` });
    assertEquals(table?.targets["linux-x64"], { agent: `bin/${LINUX_X64}/agent` });

    const findings = await desktopLibrariesDoctorFindings(root, cfg.desktop, {
      os: "darwin",
      arch: "aarch64",
    });
    assert(findings !== null && findings.some((f) => f.message.includes('executable "agent"')));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Deliverable 3: GPUI & raw backend follow-ups
// ---------------------------------------------------------------------------------------------

Deno.test("pinFromRelease pins webview-gtk4, raw, and gpui archives when present in release manifest", () => {
  const version = "3.0.0-denext.99";
  const tag = `denext-runtime-v${version}`;
  const base = `https://github.com/Brainwires/deno/releases/download/${tag}`;
  const entry = (target: string, backend: string, sha: string) => {
    const format = target.includes("windows") ? "zip" : "tar.gz";
    const file = `deno-desktop-runtime-${version}-${target}-${backend}.${format}`;
    return { file, url: `${base}/${file}`, sha256: sha, size: 1024, format };
  };
  const s1 = "1".repeat(64);
  const s2 = "2".repeat(64);
  const s3 = "3".repeat(64);
  const s4 = "4".repeat(64);
  const w = entry(LINUX_X64, "webview", s1);
  const w4 = entry(LINUX_X64, "webview-gtk4", s2);
  const r = entry(LINUX_X64, "raw", s3);
  const g = entry(LINUX_X64, "gpui", s4);
  const sums = [
    `${s1}  ${w.file}`,
    `${s2}  ${w4.file}`,
    `${s3}  ${r.file}`,
    `${s4}  ${g.file}`,
  ].join("\n");
  const manifest = {
    schema: 1,
    name: "deno-desktop-runtime",
    version,
    tag,
    deno: { version: "2.9.8", sha: "a".repeat(40) },
    laufey: { sha: "b".repeat(40), apiVersion: 73 },
    targets: {
      [LINUX_X64]: {
        runtimeLib: "libdenort.so",
        webview: w,
        "webview-gtk4": w4,
        raw: r,
        gpui: g,
      },
    },
  };
  const pin = pinFromRelease(tag, manifest, sums);
  assertEquals(pin.targets[LINUX_X64].webview?.sha256, s1);
  assertEquals(pin.targets[LINUX_X64]["webview-gtk4"]?.sha256, s2);
  assertEquals(pin.targets[LINUX_X64].raw?.sha256, s3);
  assertEquals(pin.targets[LINUX_X64].gpui?.sha256, s4);
});

Deno.test("app-update, renderer-inspect, installers, windows note, and cross-host rename handle raw & gpui", async () => {
  assert(isAppUpdatePlatform(`${MAC_ARM64}-gpui`));
  assert(isAppUpdatePlatform(`${LINUX_X64}-raw`));
  assert(isAppUpdatePlatform(`${LINUX_X64}-gpui-appimage`));
  assert(!isAppUpdatePlatform(`${MAC_ARM64}-gpui-appimage`));

  const tmp = await Deno.makeTempDir();
  try {
    const gpuiApp = join(tmp, "My.app");
    await Deno.mkdir(join(gpuiApp, "Contents", "MacOS"), { recursive: true });
    await Deno.writeTextFile(join(gpuiApp, "Contents", "MacOS", "laufey_gpui"), "bin");
    assertEquals(await appUpdatePlatformKey(gpuiApp, MAC_ARM64), `${MAC_ARM64}-gpui`);

    const rawDir = join(tmp, "raw-linux");
    await Deno.mkdir(rawDir, { recursive: true });
    await Deno.writeTextFile(join(rawDir, "laufey_winit"), "bin");
    assertEquals(await appUpdatePlatformKey(rawDir, LINUX_X64), `${LINUX_X64}-raw`);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }

  for (const backend of ["gpui", "raw"] as const) {
    for (const os of ["darwin", "linux", "windows"] as const) {
      const plan = inspectRendererPlan(backend, os, { host: "127.0.0.1", port: 9222 });
      assertEquals(plan.protocol, "none");
      assertEquals(plan.env, {});
      assertStringIncludes(plan.notes[0], backend);
    }
  }

  const gpuiMeta = packageMetaFrom({}, { desktop: { backend: "gpui" } }, "App", undefined, "linux");
  assert(linuxHostLibraries(gpuiMeta).includes("libvulkan.so.1"));
  assert(!linuxHostLibraries(gpuiMeta).includes("libwebkit2gtk-4.1.so.0"));

  assertStringIncludes(desktopWindowsTargetNote("gpui", []), "no WebView2 runtime");
  assertStringIncludes(desktopWindowsTargetNote("raw", []), "no WebView2 runtime");

  assertEquals(crossHostBackendRename("darwin", WIN_X64, "gpui"), {
    dir: "backends/gpui/target/release",
    from: "laufey_gpui.exe",
    to: "laufey_gpui",
  });
  assertEquals(crossHostBackendRename("darwin", WIN_X64, "raw"), {
    dir: "target/release",
    from: "laufey_winit.exe",
    to: "laufey_winit",
  });
});

Deno.test("Platform.OS & Platform.select report native desktop OS on GPUI and stay web on WebView/CEF", () => {
  const g = globalThis as { __denext?: Record<string, unknown> };
  const prev = g.__denext;
  try {
    g.__denext = { os: "darwin", backend: "webview" };
    assertEquals(Platform.OS, "web");
    assertEquals(Platform.constants.nativeTree, false);
    assertEquals(Platform.select({ web: "dom", macos: "mac", native: "nat" }), "dom");

    g.__denext = { os: "darwin", backend: "gpui" };
    assertEquals(Platform.OS, "macos");
    assertEquals(Platform.constants.nativeTree, true);
    assertEquals(Platform.constants.desktopBackend, "gpui");
    assertEquals(Platform.constants.systemName, "macOS");
    assertEquals(Platform.select({ web: "dom", macos: "mac", native: "nat" }), "mac");
    assertEquals(Platform.select({ web: "dom", native: "nat", default: "def" }), "nat");

    g.__denext = { os: "linux", nativeTree: true };
    assertEquals(Platform.OS, "linux");
    assertEquals(Platform.constants.systemName, "Linux");
    assertEquals(Platform.select({ web: "dom", linux: "lin", default: "def" }), "lin");
  } finally {
    if (prev === undefined) delete g.__denext;
    else g.__denext = prev;
  }
});
