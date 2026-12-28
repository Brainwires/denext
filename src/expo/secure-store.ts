/**
 * `expo-secure-store` for denext: the async API over `denext/mobile`'s
 * {@linkcode secureStore} (the iOS Keychain / Android Keystore through
 * `@aparajita/capacitor-secure-storage` in the Capacitor shell; a plain IndexedDB database on
 * the web, which is NOT secret).
 *
 * The synchronous `getItem` / `setItem` are not provided: the Capacitor bridge is
 * asynchronous. `keychainService` namespaces the key. `requireAuthentication` stores the value
 * biometric-gated (`secureStore.set(key, value, { requireBiometric: true })`): reading it asks
 * for Face ID / Touch ID / a fingerprint first (`denext mobile add biometrics`), with
 * `authenticationPrompt` as the reason. **The gate is in denext's code, not a Keychain access
 * control** (the secure-storage plugin has none), so it is weaker than Expo's: native code in
 * the app could read the item. On the web, which has no secret store, `isAvailableAsync()` is
 * `false` and a `requireAuthentication` value is refused rather than stored in plain IndexedDB.
 * `keychainAccessible` picks the iOS Keychain class (`secureStore.set`'s `accessibility`): the
 * constants map as `WHEN_UNLOCKED` (default), `WHEN_UNLOCKED_THIS_DEVICE_ONLY`,
 * `AFTER_FIRST_UNLOCK`, `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` and
 * `WHEN_PASSCODE_SET_THIS_DEVICE_ONLY` one to one. The deprecated `ALWAYS*` classes (Apple
 * deprecated `kSecAttrAccessibleAlways`, and recommends `AfterFirstUnlock`, as does Expo's own
 * deprecation note) map to `AFTER_FIRST_UNLOCK` and `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`. A
 * `requireAuthentication` value is always `WHEN_PASSCODE_SET_THIS_DEVICE_ONLY`, and an unknown
 * number keeps the default. On Android and the web the class has no effect (see
 * `SecureStoreSetOptions.accessibility`). The access group is accepted and ignored.
 *
 * @example
 * ```ts
 * import * as SecureStore from "denext/expo/secure-store";
 *
 * await SecureStore.setItemAsync("token", token);
 * const saved = await SecureStore.getItemAsync("token");
 * ```
 *
 * @module
 */

import { biometricPlugin } from "@denext/mobile/biometrics";
import {
  secureStore,
  type SecureStoreAccessibility,
  secureStoreIsSecret,
} from "@denext/mobile/secure-store";

/** A Keychain accessibility class (`keychainAccessible`). */
export type KeychainAccessibilityConstant = number;

/** Accessible after the first unlock following a restart. */
export const AFTER_FIRST_UNLOCK: KeychainAccessibilityConstant = 0;
/** As `AFTER_FIRST_UNLOCK`, not migrated to a new device. */
export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: KeychainAccessibilityConstant = 1;
/** Always accessible. @deprecated Use an accessibility class that protects the item. */
export const ALWAYS: KeychainAccessibilityConstant = 2;
/** Only while a passcode is set, on this device. */
export const WHEN_PASSCODE_SET_THIS_DEVICE_ONLY: KeychainAccessibilityConstant = 3;
/** As `ALWAYS`, on this device. @deprecated Use an accessibility class that protects the item. */
export const ALWAYS_THIS_DEVICE_ONLY: KeychainAccessibilityConstant = 4;
/** Only while the device is unlocked. */
export const WHEN_UNLOCKED: KeychainAccessibilityConstant = 5;
/** As `WHEN_UNLOCKED`, on this device. */
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY: KeychainAccessibilityConstant = 6;

/** Options every call takes. */
export interface SecureStoreOptions {
  /** A namespace: the same key under another service is a different item. */
  keychainService?: string;
  /** Ask for biometrics before the value can be read (set it when storing). */
  requireAuthentication?: boolean;
  /**
   * Android: whether the prompt asks for a confirmation tap after a passive biometric (ignored:
   * the biometrics plugin's prompt decides).
   */
  requireConfirmation?: boolean;
  /** The biometric prompt's reason, when reading a gated value. */
  authenticationPrompt?: string;
  /** The iOS Keychain accessibility class (default `WHEN_UNLOCKED`). */
  keychainAccessible?: KeychainAccessibilityConstant;
  /** The iOS access group (ignored here). */
  accessGroup?: string;
}

/**
 * expo-secure-store's constants as `secureStore` classes. `ALWAYS*` are deprecated on iOS (Apple
 * and Expo both point to `AfterFirstUnlock`), so they take that class.
 */
const ACCESSIBILITY: Readonly<Record<number, SecureStoreAccessibility>> = {
  [AFTER_FIRST_UNLOCK]: "afterFirstUnlock",
  [AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY]: "afterFirstUnlockThisDeviceOnly",
  [ALWAYS]: "afterFirstUnlock",
  [WHEN_PASSCODE_SET_THIS_DEVICE_ONLY]: "whenPasscodeSetThisDeviceOnly",
  [ALWAYS_THIS_DEVICE_ONLY]: "afterFirstUnlockThisDeviceOnly",
  [WHEN_UNLOCKED]: "whenUnlocked",
  [WHEN_UNLOCKED_THIS_DEVICE_ONLY]: "whenUnlockedThisDeviceOnly",
};

/** Expo's key rule: letters, digits, `.`, `-` and `_`. */
const VALID_KEY = /^[\w.-]+$/;

/** The store key for `key` under `options.keychainService`. */
function storeKey(fn: string, key: string, options?: SecureStoreOptions): string {
  if (typeof key !== "string" || !VALID_KEY.test(key)) {
    throw new Error(
      `${fn}: invalid key "${String(key)}" (use letters, digits, ".", "-" and "_")`,
    );
  }
  return options?.keychainService ? `${options.keychainService}:${key}` : key;
}

/**
 * Whether a secure store is available: the iOS Keychain / Android Keystore plugin in the shell,
 * or the OS keychain in a Deno Desktop window. `false` on the web, where values would land in
 * plain IndexedDB (Expo's web build has no secure store either).
 *
 * @returns Whether stored values are kept secret.
 */
export function isAvailableAsync(): Promise<boolean> {
  return secureStoreIsSecret();
}

/**
 * The value stored under `key`.
 *
 * @param key The key.
 * @param options `keychainService` namespaces it; `authenticationPrompt` is the reason shown
 * when the value is biometric-gated.
 * @returns The value, or null when there is none.
 */
export async function getItemAsync(
  key: string,
  options?: SecureStoreOptions,
): Promise<string | null> {
  const gate = options?.authenticationPrompt === undefined
    ? undefined
    : { reason: options.authenticationPrompt };
  return await secureStore.get(storeKey("getItemAsync", key, options), gate);
}

/**
 * Store `value` under `key`.
 *
 * @param key The key.
 * @param value The value (a string).
 * @param options `keychainService` namespaces it; `requireAuthentication` gates it behind
 * biometrics; `keychainAccessible` picks the Keychain class.
 * @returns A promise that settles once stored.
 */
export async function setItemAsync(
  key: string,
  value: string,
  options?: SecureStoreOptions,
): Promise<void> {
  if (typeof value !== "string") {
    throw new Error("setItemAsync: the value must be a string (JSON.stringify it)");
  }
  const gated = options?.requireAuthentication === true;
  const accessibility = gated || options?.keychainAccessible === undefined
    ? undefined
    : ACCESSIBILITY[options.keychainAccessible];
  await secureStore.set(storeKey("setItemAsync", key, options), value, {
    requireBiometric: gated,
    ...(accessibility && { accessibility }),
  });
}

/**
 * Delete `key` (a missing key is not an error).
 *
 * @param key The key.
 * @param options `keychainService` namespaces it.
 * @returns A promise that settles once deleted.
 */
export async function deleteItemAsync(key: string, options?: SecureStoreOptions): Promise<void> {
  await secureStore.delete(storeKey("deleteItemAsync", key, options));
}

/**
 * Whether items can be protected with biometrics: inside the iOS/Android shell with the
 * biometric plugin installed (`denext mobile add biometrics`). Synchronous, so it cannot tell
 * whether a biometric is enrolled; `authenticateBiometric` reports that.
 *
 * @returns `true` when the plugin is there.
 */
export function canUseBiometricAuthentication(): boolean {
  return biometricPlugin() !== undefined;
}
