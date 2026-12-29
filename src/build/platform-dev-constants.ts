// Leaf platform constants shared between the desktop runtime, dev-token handling, and platform
// file resolution without pulling the full platform-extensions graph into packaged desktop apps.

/** The environment variable a parent sets to choose the export's target (`--platform` wins). */
export const PLATFORM_ENV = "DENEXT_PLATFORM";

/**
 * The query parameter a shell adds to the dev server URL to name its target
 * (`?__denext_platform=ios`); the dev server pins it in a cookie of the same name.
 */
export const DEV_PLATFORM_PARAM = "__denext_platform";

/** The request header the desktop dev window's proxy sends on every request (its OS). */
export const DEV_PLATFORM_HEADER = "x-denext-platform";

/** The target a Deno Desktop OS packages for (`Deno.build.os` spelling). */
export function desktopPlatform(os: string): "macos" | "windows" | "linux" {
  if (os === "darwin" || os === "macos") return "macos";
  return os === "windows" ? "windows" : "linux";
}
