/**
 * Low-level Capacitor `@capacitor/app` and `@capacitor/device` application-identity helpers
 * shared by `denext/expo/application` and `react-native-device-info`: the app's name, bundle /
 * application id, version and build number, plus the Android id and iOS `identifierForVendor`.
 *
 * In the shell the four constants start from the Expo app config
 * (`globalThis.__DENEXT_EXPO_CONFIG__`: `name`, `version`, `ios.bundleIdentifier` /
 * `android.package`, `ios.buildNumber` / `android.versionCode`) and are updated with the native
 * values once `@capacitor/app`'s `getInfo()` answers. They are ES module live bindings; await
 * {@linkcode applicationInfoAsync} to observe the settled native values. On the web they are
 * `null`.
 *
 * @module
 */

import { nativePlatform } from "./bridge.ts";
import { nativePlugin } from "./plugin.ts";

/** The JS side of `@capacitor/app` (the call read here). */
interface AppPlugin {
  getInfo(): Promise<{ name?: string; id?: string; build?: string; version?: string }>;
}

/** The JS side of `@capacitor/device` (the call read here). */
interface DevicePlugin {
  getId(): Promise<{ identifier?: string }>;
}

/** The global the Expo build / shell injects the app config into. */
const EXPO_CONFIG_GLOBAL = "__DENEXT_EXPO_CONFIG__";

/** The Expo app config on `globalThis`, or null. */
function expoConfigGlobal(): Record<string, unknown> | null {
  const value = (globalThis as Record<string, unknown>)[EXPO_CONFIG_GLOBAL];
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : null;
}

/** The app's human-readable name (`CFBundleDisplayName` / the Android label), or null. */
export let applicationName: string | null = null;
/** The bundle id (iOS) or application id (Android), or null. */
export let applicationId: string | null = null;
/** The version string (`CFBundleShortVersionString` / `versionName`), or null. */
export let nativeApplicationVersion: string | null = null;
/** The build (`CFBundleVersion` / `versionCode`), or null. */
export let nativeBuildVersion: string | null = null;

/** The Android id, once `@capacitor/device` has answered. */
let androidId: string | null = null;

/** The four constants, as {@linkcode applicationInfoAsync} reports them. */
export interface ApplicationInfo {
  /** {@linkcode applicationName}. */
  applicationName: string | null;
  /** {@linkcode applicationId}. */
  applicationId: string | null;
  /** {@linkcode nativeApplicationVersion}. */
  nativeApplicationVersion: string | null;
  /** {@linkcode nativeBuildVersion}. */
  nativeBuildVersion: string | null;
}

/** A string, or null for anything else (a number build code becomes its string). */
function text(value: unknown): string | null {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value !== "" ? value : null;
}

/** A nested object of the Expo config (`ios`, `android`), or an empty one. */
function section(config: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = config[key];
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

/** Seed the constants from the Expo app config, for the shell's platform. */
function seedFromConfig(platform: "ios" | "android"): void {
  const config = expoConfigGlobal();
  if (!config) return;
  const own = section(config, platform);
  applicationName = text(config.name);
  nativeApplicationVersion = text(config.version);
  applicationId = text(platform === "ios" ? own.bundleIdentifier : own.package);
  nativeBuildVersion = text(platform === "ios" ? own.buildNumber : own.versionCode);
}

/** Read the native values (and, on Android, the Android id) into the constants. */
async function readNative(): Promise<void> {
  const app = nativePlugin<AppPlugin>("App", ["getInfo"]);
  const device = nativePlugin<DevicePlugin>("Device", ["getId"]);
  const [info, id] = await Promise.all([
    app?.getInfo().catch(() => null),
    nativePlatform() === "android" ? device?.getId().catch(() => null) : undefined,
  ]);
  if (info) {
    applicationName = text(info.name) ?? applicationName;
    applicationId = text(info.id) ?? applicationId;
    nativeApplicationVersion = text(info.version) ?? nativeApplicationVersion;
    nativeBuildVersion = text(info.build) ?? nativeBuildVersion;
  }
  if (id) androidId = text(id.identifier);
}

/** The native read, started once when this module loads inside the shell. */
let ready: Promise<void> = Promise.resolve();

/** Start over: seed and read the native values again (for tests and hot reload). */
function load(): void {
  const platform = nativePlatform();
  applicationName =
    applicationId =
    nativeApplicationVersion =
    nativeBuildVersion =
      null;
  androidId = null;
  if (platform === "web") {
    ready = Promise.resolve();
    return;
  }
  seedFromConfig(platform);
  ready = readNative();
}

load();

/**
 * The constants once the shell's `@capacitor/app` has answered (resolves immediately on the web).
 *
 * @returns The name, id, version and build.
 */
export async function applicationInfoAsync(): Promise<ApplicationInfo> {
  await ready;
  return { applicationName, applicationId, nativeApplicationVersion, nativeBuildVersion };
}

/**
 * Re-read the constants for the current platform: the Expo config, then the native plugins.
 * For tests that switch between a faked shell and the web.
 *
 * @returns The constants, once read.
 */
export function reloadApplicationInfoForTesting(): Promise<ApplicationInfo> {
  load();
  return applicationInfoAsync();
}

/**
 * The cached Android id (`Settings.Secure.ANDROID_ID`) read from `@capacitor/device`'s `getId()`,
 * or `null` off Android / before {@linkcode applicationInfoAsync} resolves / without the plugin.
 */
export function readAndroidId(): string | null {
  return nativePlatform() === "android" ? androidId : null;
}

/**
 * Read the iOS `identifierForVendor` from `@capacitor/device`'s `getId()`, or `null` off iOS or
 * without the plugin.
 */
export async function readIosIdForVendorAsync(): Promise<string | null> {
  if (nativePlatform() !== "ios") return null;
  const device = nativePlugin<DevicePlugin>("Device", ["getId"]);
  return device ? text((await device.getId()).identifier) : null;
}
