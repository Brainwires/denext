/**
 * `expo-application` for denext: the app's name, id, version and build over `@capacitor/app`'s
 * `getInfo()`, and the vendor / Android ids over `@capacitor/device`'s `getId()` (`denext
 * mobile add device`; `@capacitor/app` comes with `deep-links` or `back`).
 *
 * Expo's constants are synchronous (JSI); the Capacitor bridge is not. In the shell they start
 * from the Expo app config (`globalThis.__DENEXT_EXPO_CONFIG__`: `name`, `version`,
 * `ios.bundleIdentifier` / `android.package`, `ios.buildNumber` / `android.versionCode`) and
 * are replaced by the native values once `getInfo()` answers, a moment after this module
 * loads. They are live bindings, so a read after that sees the native values; await
 * {@linkcode applicationInfoAsync} to be sure. On the web they are `null`, as in Expo's web
 * build.
 *
 * Install and update times, the install referrer and the push environment are not
 * observable through the plugins: those calls reject with `ERR_UNAVAILABLE`.
 *
 * @example
 * ```ts
 * import * as Application from "denext/expo/application";
 *
 * await Application.applicationInfoAsync();
 * console.log(Application.applicationId, Application.nativeApplicationVersion);
 * ```
 *
 * @module
 */

import { nativePlatform } from "@denext/mobile/bridge";
import { nativePlugin } from "@denext/mobile/plugin";
import { readAndroidId, readIosIdForVendorAsync } from "@denext/mobile/app-info";
import { unavailable } from "./internal/common.ts";

export {
  applicationId,
  type ApplicationInfo,
  applicationInfoAsync,
  applicationName,
  nativeApplicationVersion,
  nativeBuildVersion,
  reloadApplicationInfoForTesting,
} from "@denext/mobile/app-info";

/** How an iOS build was distributed. */
export enum ApplicationReleaseType {
  /** Not known (the only answer here outside a simulator). */
  UNKNOWN = 0,
  /** A simulator build. */
  SIMULATOR = 1,
  /** An enterprise build. */
  ENTERPRISE = 2,
  /** A development build. */
  DEVELOPMENT = 3,
  /** An ad hoc build. */
  AD_HOC = 4,
  /** An App Store build. */
  APP_STORE = 5,
}

/** The APNs environment of an iOS build. */
export type PushNotificationServiceEnvironment = "development" | "production" | null;

/** The JS side of `@capacitor/device` (the simulator check read here). */
interface DevicePlugin {
  getInfo(): Promise<{ isVirtual?: boolean }>;
}

/**
 * The Android id (`Settings.Secure.ANDROID_ID`, per app-signing key, user and device), from
 * `@capacitor/device`'s `getId()`. Android only.
 *
 * @returns The id.
 * @throws `ERR_UNAVAILABLE` off Android, and on Android before the plugin has answered (await
 *   {@linkcode applicationInfoAsync}) or without `@capacitor/device`.
 */
export function getAndroidId(): string {
  if (nativePlatform() !== "android") {
    throw unavailable("expo-application", "getAndroidId", "It exists on Android only.");
  }
  const id = readAndroidId();
  if (id === null) {
    throw unavailable(
      "expo-application",
      "getAndroidId",
      "It is read from @capacitor/device (`denext mobile add device`) once the app starts; " +
        "await applicationInfoAsync() first.",
    );
  }
  return id;
}

/**
 * The Play install referrer. No Capacitor plugin reads it.
 *
 * @returns Never resolves.
 * @throws `ERR_UNAVAILABLE`, always.
 */
export function getInstallReferrerAsync(): Promise<string> {
  return Promise.reject(
    unavailable(
      "expo-application",
      "getInstallReferrerAsync",
      "No Capacitor plugin reads the Play install referrer.",
    ),
  );
}

/** Reject off iOS with `name`'s unavailability. */
function requireIos(name: string): void {
  if (nativePlatform() !== "ios") {
    throw unavailable("expo-application", name, "It exists in the iOS shell only.");
  }
}

/**
 * The iOS `identifierForVendor`, from `@capacitor/device`'s `getId()`.
 *
 * @returns The id, or null without `@capacitor/device`.
 * @throws `ERR_UNAVAILABLE` outside the iOS shell.
 */
export async function getIosIdForVendorAsync(): Promise<string | null> {
  requireIos("getIosIdForVendorAsync");
  return await readIosIdForVendorAsync();
}

/**
 * How the iOS build was distributed: `SIMULATOR` in a simulator (from `@capacitor/device`),
 * else `UNKNOWN` (the provisioning profile is not readable from the web view).
 *
 * @returns The release type.
 * @throws `ERR_UNAVAILABLE` outside the iOS shell.
 */
export async function getIosApplicationReleaseTypeAsync(): Promise<ApplicationReleaseType> {
  requireIos("getIosApplicationReleaseTypeAsync");
  const device = nativePlugin<DevicePlugin>("Device", ["getInfo"]);
  const info = await device?.getInfo().catch(() => null);
  return info?.isVirtual === true
    ? ApplicationReleaseType.SIMULATOR
    : ApplicationReleaseType.UNKNOWN;
}

/**
 * The APNs environment of the iOS build. Not readable from the web view.
 *
 * @returns `null` (unknown).
 * @throws `ERR_UNAVAILABLE` outside the iOS shell.
 */
export async function getIosPushNotificationServiceEnvironmentAsync(): Promise<
  PushNotificationServiceEnvironment
> {
  requireIos("getIosPushNotificationServiceEnvironmentAsync");
  return await Promise.resolve(null);
}

/**
 * When the app was installed. No Capacitor plugin reports it.
 *
 * @returns Never resolves.
 * @throws `ERR_UNAVAILABLE`, always.
 */
export function getInstallationTimeAsync(): Promise<Date> {
  return Promise.reject(
    unavailable("expo-application", "getInstallationTimeAsync", "No Capacitor plugin reports it."),
  );
}

/**
 * When the app was last updated. No Capacitor plugin reports it.
 *
 * @returns Never resolves.
 * @throws `ERR_UNAVAILABLE`, always.
 */
export function getLastUpdateTimeAsync(): Promise<Date> {
  return Promise.reject(
    unavailable("expo-application", "getLastUpdateTimeAsync", "No Capacitor plugin reports it."),
  );
}
