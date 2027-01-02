// Internal packaging barrel dynamically loaded by `denext/desktop` (`./desktop.ts`) via a
// computed specifier so `deno desktop` (a compile) never embeds build-time / packaging-only
// modules (SWC, Photon, installers, code-signing, runtime downloaders) into packaged desktop apps.

export { bundleDesktopExecutables, bundleDesktopLibraries } from "./desktop-bundle-libraries.ts";
export { syncDesktopAppConfig, writeLaufeyLaunchConfig } from "./desktop-app-config.ts";
export { desktopIncludeArgs, desktopNpmArgs, desktopPackageFlags } from "./desktop-capabilities.ts";
export { desktopDenoFlagArgs } from "./desktop-deno-flags.ts";
export { desktopRuntimeEnv } from "./desktop-runtime.ts";
export { buildDesktopAppImage } from "./desktop-appimage.ts";
export {
  buildDesktopDeb,
  buildDesktopMsi,
  buildDesktopRpm,
  buildDesktopTarball,
  desktopAppVersion,
  desktopInstallerPlan,
  desktopPackageMeta,
} from "./desktop-installers.ts";
export { desktopMacosSigning, macosSigningEntitlements } from "./desktop-macos-signing.ts";
export { desktopNotarizeMacos, desktopSignMacosDmg } from "./desktop-macos-distribute.ts";
export {
  buildDesktopBundle,
  desktopAppName,
  desktopBackendArgs,
  desktopHasTool,
  desktopIconArgs,
  desktopMsiProblem,
  desktopOptionalInstaller,
  desktopPeFiles,
  desktopRequireTool,
  desktopRun,
  desktopSignWindows,
  desktopWithAppVersion,
  prepareDesktopPackage,
  runDesktopPackageMain,
  stampDesktopWindowsBundle,
} from "./desktop-package-script.ts";
export { desktopTreeManifest, stampDesktopTreeManifest } from "./desktop-tree-manifest.ts";
export { bundleDesktopVcRuntime } from "./desktop-vc-runtime.ts";
export { desktopCheckCefSignature } from "./desktop-windows-trust.ts";
