/**
 * Package root URL of `@denext/react-native` (`file://…` in a local workspace checkout,
 * `https://jsr.io/@denext/react-native/<ver>/` when installed from JSR).
 *
 * Used by `@denext/denext`'s build pipeline to locate prebuilt runtime entry points and
 * source-loaded animation helpers in both local and JSR-published runs.
 *
 * @module
 */

/** Base URL of this `@denext/react-native` package, always ending with `/`. */
export const REACT_NATIVE_PACKAGE_URL: string = new URL("./", import.meta.url).href;
