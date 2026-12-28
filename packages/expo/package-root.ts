/**
 * Package root URL of `@denext/expo` (`file://…` in a local workspace checkout,
 * `https://jsr.io/@denext/expo/<ver>/` when installed from JSR).
 *
 * Used by `@denext/denext`'s build pipeline to locate prebuilt Expo shim entry points in both
 * local and JSR-published runs.
 *
 * @module
 */

/** Base URL of this `@denext/expo` package, always ending with `/`. */
export const EXPO_PACKAGE_URL: string = new URL("./", import.meta.url).href;
