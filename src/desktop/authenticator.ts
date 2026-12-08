/**
 * The platform authenticator for `desktop.ts` and extensions: `authenticator` from
 * `denext/desktop` and an extension's `host.authenticator` — the OS verifying the user (Touch ID /
 * the account password, Windows Hello, polkit) and ECDSA P-256 keys the OS holds (the Secure
 * Enclave or the Keychain, the TPM or the Software Key Storage Provider, the Secret Service), what
 * an app needs to be a real authenticator behind its WebAuthn provider
 * ({@link ./webauthn-provider.ts}).
 *
 * The runtime contract: a Deno Desktop runtime with it has `Deno.desktop.authenticator`
 * (`capabilities()`, `verifyUser({ prompt, polkitAction?, timeoutMs?, windowId? })`,
 * `keys.create / sign / get / delete / list`), whose calls take the runtime's numeric window id.
 * denext takes its own window id (`"main"`, `"panel"`, the id `windows.open` returned) instead and
 * maps it; everything else, the runtime's errors included (`Deno.errors.NotFound`,
 * `AlreadyExists`, `NotSupported`, an `AbortError` `DOMException`, an `Error`), passes through
 * unchanged. On a runtime without it `capabilities()` reports everything `false` with a `reason`,
 * `verifyUser()` resolves `{ result: "unavailable", reason }`, and every key call rejects with an
 * `unsupported` {@linkcode DesktopCapError}.
 *
 * No `desktop add` capability enables it and no permission is baked for it: the runtime needs
 * none.
 *
 * **Security.** Software keys (`protection: "software"`) are kept from other apps, not from code
 * in the app's own process; only `"secure-enclave"` / `"tpm"` keys never leave the hardware
 * (`hardwareOnly`). `userVerification: "app"` is the backend's promise, not the hardware's. Nothing
 * here logs data to sign, a signature or a key.
 *
 * Runtime-only (never a client bundle).
 *
 * @module
 */

import { DesktopCapError } from "./extension.ts";

/** What {@linkcode DesktopAuthenticator.capabilities} resolves with. */
export interface DesktopAuthenticatorCapabilities {
  /**
   * `verifyUser()` can ask the user now (macOS LocalAuthentication, Windows Hello set up, polkit's
   * authority on the Linux system bus).
   */
  userVerification: boolean;
  /** The key calls work. */
  keys: boolean;
  /** `keys.create()` makes Secure Enclave keys (macOS, the app signed with an access group). */
  secureEnclave: boolean;
  /** `keys.create()` makes TPM keys (Windows, the Platform Crypto Provider with P-256). */
  tpm: boolean;
  /**
   * `requireUserVerification` is enforced by the OS on the key itself (`userVerification: "os"`);
   * elsewhere the backend verifies the user before each signature (`"app"`).
   */
  boundUserVerification: boolean;
  /** Why user verification or hardware keys are missing; absent when nothing is. */
  reason?: string;
}

/**
 * How `verifyUser()` ended: the OS verified the user; the prompt was dismissed or timed out;
 * nothing here can verify; or not verified (a wrong password, too many attempts).
 */
export type DesktopUserVerificationResult = "verified" | "cancelled" | "unavailable" | "failed";

/** What `verifyUser()` resolves with: how it ended and, when the user wasn't verified, why. */
export interface DesktopUserVerification {
  /** How it ended. */
  result: DesktopUserVerificationResult;
  /** Why the user wasn't verified, when the OS or the runtime said. */
  reason?: string;
}

/** Options of {@linkcode DesktopAuthenticator.verifyUser}. */
export interface DesktopVerifyUserOptions {
  /** Shown in the OS's prompt (non-empty). */
  prompt: string;
  /**
   * Linux: the polkit action the app installs. Ignored elsewhere; on Linux without it the result
   * is `"unavailable"`.
   */
  polkitAction?: string;
  /** Gives up with `"cancelled"` after this many milliseconds (`0` or absent: 120 s; at most 600 s). */
  timeoutMs?: number;
  /**
   * The denext id of the window that owns the prompt where the OS has one (Windows Hello's
   * dialog): `"main"`, `"panel"` or an id `windows.open` returned. Absent, or a window that is not
   * open: the app's foreground or first visible window.
   */
  window?: string;
}

/** A key of {@linkcode DesktopAuthenticator.keys} (binary members unpadded base64url). */
export interface DesktopAuthenticatorKey {
  /** The tag the app named it by. */
  tag: string;
  /**
   * Where the private key lives: a Secure Enclave or TPM key never leaves the hardware; a software
   * key is kept from other apps, not from the app that made it.
   */
  protection: "secure-enclave" | "tpm" | "software";
  /**
   * `"none"`; `"os"`: the OS refuses the key until the user is verified; `"app"`: the backend
   * verifies the user before each signature.
   */
  userVerification: "none" | "os" | "app";
  /** The COSE algorithm: `-7` (ES256). */
  algorithm: number;
  /** The SEC1 uncompressed point (65 bytes). */
  publicKey: string;
  /** The same key as a `COSE_Key`: what a registration's attested credential data carries. */
  cosePublicKey: string;
}

/** Options of `keys.create()`. */
export interface DesktopAuthenticatorKeyCreateOptions {
  /** Every signature needs the user verified. */
  requireUserVerification?: boolean;
  /** Secure Enclave or TPM only: `Deno.errors.NotSupported` instead of a software key. */
  hardwareOnly?: boolean;
}

/** Options of `keys.sign()`. */
export interface DesktopAuthenticatorKeySignOptions {
  /** `"der"` (default, what a WebAuthn ES256 `signature` is) or `"raw"` (`r || s`, 64 bytes). */
  format?: "der" | "raw";
  /** The verification prompt, for a key that needs the user verified. */
  prompt?: string;
  /** Linux: the polkit action for that verification. */
  polkitAction?: string;
  /** The verification's timeout in milliseconds (`0` or absent: 120 s). */
  timeoutMs?: number;
  /**
   * The denext id of the window that owns the verification prompt where the OS has one. Absent,
   * or a window that is not open: the app's foreground or first visible window.
   */
  window?: string;
}

/** The authenticator's keys, named by a `tag` the app picks (1 to 128 of `A-Z a-z 0-9 . _ -`). */
export interface DesktopAuthenticatorKeys {
  /**
   * Make the key `tag`: Secure Enclave or TPM when present, else software (reported as such),
   * unless `hardwareOnly`. A taken tag rejects with `Deno.errors.AlreadyExists`.
   */
  create(
    tag: string,
    options?: DesktopAuthenticatorKeyCreateOptions,
  ): Promise<DesktopAuthenticatorKey>;
  /**
   * Sign `data` (1 to 65536 bytes) with the key `tag`: ECDSA over its SHA-256. For a WebAuthn
   * assertion, `authenticatorData || clientDataHash` (the request's hash, decoded).
   */
  sign(
    tag: string,
    data: Uint8Array,
    options?: DesktopAuthenticatorKeySignOptions,
  ): Promise<Uint8Array>;
  /** The key's document (`Deno.errors.NotFound` for a missing one). */
  get(tag: string): Promise<DesktopAuthenticatorKey>;
  /** Delete the key for good. */
  delete(tag: string): Promise<void>;
  /** The app's keys whose tag starts with `prefix` (absent or `""`: all), sorted by tag. */
  list(prefix?: string): Promise<DesktopAuthenticatorKey[]>;
}

/**
 * The platform authenticator ({@link ./authenticator.ts}): `capabilities()`, `verifyUser()` and
 * `keys`. On a runtime without `Deno.desktop.authenticator`, `capabilities()` reports everything
 * `false` with a `reason`, `verifyUser()` resolves `{ result: "unavailable", reason }` and the key
 * calls reject with an `unsupported` {@linkcode DesktopCapError}.
 */
export interface DesktopAuthenticator {
  /** What exists here, and why something is missing. Asks the OS: call it once at start-up. */
  capabilities(): Promise<DesktopAuthenticatorCapabilities>;
  /** Ask the OS to verify the user (Touch ID / the password, Windows Hello, polkit's agent). */
  verifyUser(options: DesktopVerifyUserOptions): Promise<DesktopUserVerification>;
  /** The app's keys. */
  readonly keys: DesktopAuthenticatorKeys;
}

/** The runtime's `Deno.desktop.authenticator`, as far as it is called. */
interface RuntimeAuthenticator {
  capabilities(): Promise<DesktopAuthenticatorCapabilities>;
  verifyUser(options: object): Promise<DesktopUserVerification>;
  readonly keys: {
    create(tag: string, options?: object): Promise<DesktopAuthenticatorKey>;
    sign(tag: string, data: Uint8Array, options?: object): Promise<Uint8Array>;
    get(tag: string): Promise<DesktopAuthenticatorKey>;
    delete(tag: string): Promise<void>;
    list(prefix?: string): Promise<DesktopAuthenticatorKey[]>;
  };
}

/** Why there is no authenticator on a runtime without it. */
const NO_RUNTIME =
  "this Deno Desktop runtime has no platform authenticator (Deno.desktop.authenticator)";

/** `Deno.desktop` of the running runtime, or `undefined`. */
function runtimeDesktop(): unknown {
  try {
    return (Deno as unknown as { desktop?: unknown }).desktop;
  } catch {
    return undefined;
  }
}

/** The runtime's authenticator in `desktop`, or `undefined`. */
function runtimeAuthenticatorOf(desktop: unknown): RuntimeAuthenticator | undefined {
  try {
    const a = (desktop as { authenticator?: unknown } | null | undefined)?.authenticator as
      | Partial<RuntimeAuthenticator>
      | null
      | undefined;
    return a && typeof a.capabilities === "function" && typeof a.verifyUser === "function" &&
        a.keys && typeof a.keys.sign === "function"
      ? a as RuntimeAuthenticator
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the running runtime has the platform authenticator (`Deno.desktop.authenticator`).
 * Feature-detected; whether the OS can verify or hold keys is `capabilities()`'s answer.
 *
 * @param desktop `Deno.desktop` (default: the running runtime's).
 * @returns Whether the runtime has it.
 */
export function runtimeHasAuthenticator(desktop: unknown = runtimeDesktop()): boolean {
  return runtimeAuthenticatorOf(desktop) !== undefined;
}

/** Options for {@linkcode createDesktopAuthenticator}. */
export interface DesktopAuthenticatorHostOptions {
  /** `Deno.desktop` (default: the running runtime's, read at each call). */
  readonly desktop?: () => unknown;
  /**
   * The runtime's id of the window denext names `id`, or `undefined` when it is not open (default:
   * {@linkcode bindAuthenticatorWindows}'s, else none).
   */
  readonly runtimeWindowId?: (id: string) => number | undefined;
}

/** The window lookup `runDesktop` installs for the module's {@linkcode authenticator}. */
let boundWindows: ((id: string) => number | undefined) | undefined;
let boundDesktop: unknown;

/**
 * Install how the module's {@linkcode authenticator} maps a denext window id to the runtime's
 * and which `Deno.desktop` it calls (`runDesktop` calls it once its windows are set up, with the
 * runtime it started on). Internal; not part of `denext/desktop`.
 *
 * @param lookup The runtime id of an open window, or `undefined` to forget the lookup (and the
 *   bound runtime).
 * @param desktop The `Deno.desktop` to call; omitted, the global one at each call.
 */
export function bindAuthenticatorWindows(
  lookup: ((id: string) => number | undefined) | undefined,
  desktop?: unknown,
): void {
  boundWindows = lookup;
  boundDesktop = lookup === undefined ? undefined : desktop;
}

/** The `unsupported` error a key call rejects with on a runtime without the authenticator. */
function unsupported(): DesktopCapError {
  return new DesktopCapError("unsupported", NO_RUNTIME, { status: 501 });
}

/**
 * The runtime's `windowId` for denext's `window` option, or nothing (the foreground window) when it
 * is absent or names no open window. Throws a `TypeError` for a `window` that isn't a string.
 */
function windowIdOption(
  window: unknown,
  lookup: ((id: string) => number | undefined) | undefined,
): { windowId?: number } {
  if (window === undefined) return {};
  if (typeof window !== "string") throw new TypeError("options.window must be a window id string");
  let id: number | undefined;
  try {
    id = lookup?.(window);
  } catch {
    id = undefined;
  }
  return typeof id === "number" && Number.isInteger(id) && id > 0 ? { windowId: id } : {};
}

/** The runtime's options for denext's: `window` replaced by the runtime's `windowId`. */
function runtimeOptions(
  options: unknown,
  lookup: ((id: string) => number | undefined) | undefined,
): Record<string, unknown> {
  if (options === undefined) return {};
  if (options === null || typeof options !== "object") {
    throw new TypeError("options must be an object");
  }
  const { window, ...rest } = options as Record<string, unknown> & { window?: unknown };
  // A runtime `windowId` the caller passed is not denext's: the window is named by `window`.
  delete rest.windowId;
  return { ...rest, ...windowIdOption(window, lookup) };
}

/**
 * Create a platform authenticator over `Deno.desktop.authenticator` (exported for tests; apps use
 * {@linkcode authenticator}). The runtime is looked up at each call, so a fake installed later is
 * seen.
 *
 * @param options The runtime and how a denext window id maps to the runtime's.
 * @returns The authenticator.
 */
export function createDesktopAuthenticator(
  options: DesktopAuthenticatorHostOptions = {},
): DesktopAuthenticator {
  const desktopOf = options.desktop ??
    (() => boundDesktop !== undefined ? boundDesktop : runtimeDesktop());
  const runtime = () => runtimeAuthenticatorOf(desktopOf());
  const lookup = (id: string) => (options.runtimeWindowId ?? boundWindows)?.(id);
  /** A key call on the runtime, or the `unsupported` rejection without one. */
  const keyCall = async <T>(call: (rt: RuntimeAuthenticator) => Promise<T>): Promise<T> => {
    const rt = runtime();
    if (!rt) throw unsupported();
    return await call(rt);
  };
  const keys: DesktopAuthenticatorKeys = Object.freeze({
    create: (tag: string, createOptions?: DesktopAuthenticatorKeyCreateOptions) =>
      keyCall((rt) =>
        createOptions === undefined ? rt.keys.create(tag) : rt.keys.create(tag, {
          ...createOptions,
        })
      ),
    sign: (tag: string, data: Uint8Array, signOptions?: DesktopAuthenticatorKeySignOptions) =>
      keyCall((rt) => rt.keys.sign(tag, data, runtimeOptions(signOptions, lookup))),
    get: (tag: string) => keyCall((rt) => rt.keys.get(tag)),
    delete: (tag: string) => keyCall((rt) => rt.keys.delete(tag)),
    list: (prefix?: string) =>
      keyCall((rt) => prefix === undefined ? rt.keys.list() : rt.keys.list(prefix)),
  });
  return Object.freeze({
    capabilities: async (): Promise<DesktopAuthenticatorCapabilities> => {
      const rt = runtime();
      if (!rt) {
        return {
          userVerification: false,
          keys: false,
          secureEnclave: false,
          tpm: false,
          boundUserVerification: false,
          reason: NO_RUNTIME,
        };
      }
      return await rt.capabilities();
    },
    verifyUser: async (
      verifyOptions: DesktopVerifyUserOptions,
    ): Promise<DesktopUserVerification> => {
      const rt = runtime();
      if (!rt) return { result: "unavailable", reason: NO_RUNTIME };
      return await rt.verifyUser(runtimeOptions(verifyOptions, lookup));
    },
    keys,
  });
}

/**
 * The platform authenticator, for `desktop.ts` (extensions get the same one as
 * `host.authenticator`): the OS verifying the user and P-256 keys the OS holds, to be a real
 * authenticator behind the app's WebAuthn provider. Window ids are denext's (`"main"`, `"panel"`,
 * an id `windows.open` returned). On a runtime without `Deno.desktop.authenticator`
 * `capabilities()` reports everything `false` with a `reason`, `verifyUser()` resolves
 * `{ result: "unavailable", reason }` and the key calls reject with an `unsupported`
 * {@linkcode DesktopCapError}. No `desktop add` capability and no baked permission.
 *
 * ```ts
 * import { authenticator, runDesktop } from "denext/desktop";
 * const caps = await authenticator.capabilities();
 * const app = await runDesktop({ importMetaUrl: import.meta.url });
 * app.setWebAuthnProvider(myProvider, { platform: caps.userVerification && caps.keys });
 * ```
 */
export const authenticator: DesktopAuthenticator = createDesktopAuthenticator();
