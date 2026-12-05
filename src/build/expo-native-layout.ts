// An Expo app's own native projects beside denext's Capacitor shell. Expo's CNG (`expo prebuild`)
// and the bare workflow keep the app's Xcode and Gradle projects in `ios/` and `android/` at the
// app root, where Metro, Expo Go, `expo-dev-client`, `expo prebuild`, `expo run:*` and EAS Build /
// Submit / Update expect them. Capacitor defaults to the same two folders, so a migrated Expo app
// that has (or will have) its own native projects gets its Capacitor shell under `capacitor/`
// instead (`ios.path` / `android.path` in capacitor.config.ts, which every denext mobile command
// follows through ./capacitor-native-dirs.ts). Shared by `denext migrate --from expo` (which picks
// the layout) and `denext mobile doctor` (which reports it and refuses a shared folder).

import { join } from "@std/path";
import type { NativeDirs } from "./capacitor-native-dirs.ts";

/** The folder an Expo app's Capacitor shell goes in when Expo keeps `ios/` / `android/`. */
export const EXPO_CAPACITOR_DIR = "capacitor";

/** A native platform, and the folder name Expo and Capacitor both default to. */
export type NativePlatform = keyof NativeDirs;

const PLATFORMS: readonly NativePlatform[] = ["ios", "android"];

async function isDir(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

/**
 * Whether `<root>/<platform>` is a Capacitor native project: Capacitor keeps its Xcode app in
 * `ios/App/App` (+ `App/App.xcodeproj`), and its Android project has `capacitor.settings.gradle`
 * and the synced `app/src/main/assets/capacitor.config.json`. Expo's prebuild names the Xcode
 * project after the app, directly in `ios/`, and writes neither Android file.
 */
export async function isCapacitorNativeProject(
  root: string,
  platform: NativePlatform,
): Promise<boolean> {
  const dir = join(root, platform);
  return platform === "ios"
    ? await isDir(join(dir, "App", "App")) || await isDir(join(dir, "App", "App.xcodeproj"))
    : await isFile(join(dir, "capacitor.settings.gradle")) ||
      await isFile(join(dir, "app", "src", "main", "assets", "capacitor.config.json"));
}

/**
 * Whether `<root>/<platform>` is a React Native (Expo prebuild / bare) native project: a
 * `Podfile` or an Xcode project / workspace directly in `ios/` (Capacitor's sit in `ios/App/`),
 * or a Gradle settings file that includes React Native or Expo's autolinking.
 */
async function isReactNativeProject(root: string, platform: NativePlatform): Promise<boolean> {
  const dir = join(root, platform);
  if (platform === "ios") {
    if (await isFile(join(dir, "Podfile"))) return true;
    try {
      for await (const e of Deno.readDir(dir)) {
        if (e.isDirectory && /\.(xcodeproj|xcworkspace)$/.test(e.name)) return true;
      }
    } catch { /* unreadable */ }
    return false;
  }
  for (const name of ["settings.gradle", "settings.gradle.kts"]) {
    const text = await Deno.readTextFile(join(dir, name)).catch(() => "");
    if (/react-native|expo/i.test(text)) return true;
  }
  return false;
}

/**
 * The native folders at `root` that are not Capacitor projects: what an Expo app's migration
 * leaves to Expo (an `ios/` / `android/` there is the app's own, or at least not the shell's).
 */
export async function nonCapacitorNativeFolders(root: string): Promise<NativePlatform[]> {
  const found: NativePlatform[] = [];
  for (const platform of PLATFORMS) {
    if (await isDir(join(root, platform)) && !(await isCapacitorNativeProject(root, platform))) {
      found.push(platform);
    }
  }
  return found;
}

/**
 * The app's own (Expo prebuild / bare workflow) native projects at `root`: `ios` and / or
 * `android` folders that are React Native projects, not Capacitor ones.
 */
export async function expoNativeFolders(root: string): Promise<NativePlatform[]> {
  const found: NativePlatform[] = [];
  for (const platform of await nonCapacitorNativeFolders(root)) {
    if (await isReactNativeProject(root, platform)) found.push(platform);
  }
  return found;
}

/** Why an Expo app keeps `ios/` / `android/` for Expo's own tooling. */
export interface ExpoNativeUsage {
  /** The `ios` / `android` folders that exist and are not Capacitor projects. */
  readonly folders: readonly NativePlatform[];
  /**
   * Every sign of Expo's native tooling: the folders, `eas.json` (EAS Build / Submit / Update),
   * `expo-dev-client`. Empty for an app that runs only in Expo Go / on the web so far.
   */
  readonly signals: readonly string[];
  /** A Capacitor project already sits at `ios/` or `android/` (an earlier migration's shell). */
  readonly capacitorAtDefaults: boolean;
}

/**
 * How the Expo app at `root` uses Expo's native tooling.
 *
 * @param root The app directory.
 * @param deps The app's dependencies (dev dependencies included).
 */
export async function expoNativeUsage(
  root: string,
  deps: Record<string, string>,
): Promise<ExpoNativeUsage> {
  const folders = await nonCapacitorNativeFolders(root);
  const signals = folders.map((f) => `${f}/`);
  if (await isFile(join(root, "eas.json"))) signals.push("eas.json");
  if ("expo-dev-client" in deps) signals.push("expo-dev-client");
  let capacitorAtDefaults = false;
  for (const platform of PLATFORMS) {
    if (await isCapacitorNativeProject(root, platform)) capacitorAtDefaults = true;
  }
  return { folders, signals, capacitorAtDefaults };
}

/** The Capacitor native folders under `base` (`capacitor` → `capacitor/ios`, `capacitor/android`). */
export function capacitorDirsUnder(base: string): NativeDirs {
  return { ios: `${base}/ios`, android: `${base}/android` };
}

/**
 * Normalize a `--capacitor-dir` value: a folder inside the project (POSIX, no `.` / `..`
 * segments), not Expo's own `ios/` / `android/`.
 *
 * @throws On an absolute path, one leaving the project, the project root itself, or one inside
 * `ios/` / `android/`.
 */
export function normalizeCapacitorDir(value: string): string {
  const slashed = value.replaceAll("\\", "/");
  const bad = (why: string) =>
    new Error(`--capacitor-dir must be a folder inside the project, ${why} (got ${value})`);
  if (slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) throw bad("not an absolute path");
  const parts: string[] = [];
  for (const part of slashed.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") throw bad("without `..`");
    parts.push(part);
  }
  if (parts.length === 0) throw bad("not the project root");
  if ((PLATFORMS as readonly string[]).includes(parts[0])) {
    throw bad("outside Expo's own ios/ and android/");
  }
  return parts.join("/");
}

/** Whether two project-relative folders are the same or one holds the other. */
function overlaps(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * The Expo native folders the Capacitor shell would also claim: each of `expo` that one of
 * `dirs` (`ios.path` / `android.path`) is, holds, or sits inside.
 */
export function sharedNativeFolders(
  expo: readonly NativePlatform[],
  dirs: NativeDirs,
): NativePlatform[] {
  return expo.filter((f) => overlaps(f, dirs.ios) || overlaps(f, dirs.android));
}

/** One line naming who owns which native folder. */
export function describeNativeLayout(expo: readonly NativePlatform[], dirs: NativeDirs): string {
  const capacitor = `Capacitor shell at ${dirs.ios}/ and ${dirs.android}/`;
  if (expo.length === 0) return capacitor;
  return `Expo native project${expo.length > 1 ? "s" : ""} at ${
    expo.map((f) => `${f}/`).join(" and ")
  } · ${capacitor}`;
}
