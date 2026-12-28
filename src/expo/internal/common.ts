/**
 * Helpers the `denext/expo/*` shims share: Expo's subscription and permission shapes, a
 * small event fan-out, the app-config global, and the host view the component shims render.
 * Internal: not a `denext/expo/*` entrypoint. Nothing here runs at import time.
 *
 * @module
 */

import { useCallback, useEffect, useState } from "../../runtime/hooks.ts";
export {
  blurStyle,
  createEmitter,
  type Emitter,
  flattenStyle,
  hasReactNative,
  hostView,
  type Subscription,
  subscription,
  viewStyle,
} from "@denext/react-native/compat/internal/view-helpers";

/**
 * The error a web stand-in for a native-only Expo class throws when constructed. Most (like
 * `CameraNativeModule` or `ExpoUpdatesModule`) are type declarations of what
 * `requireNativeModule` returns, not objects an app builds; the package's JS API is the way in.
 *
 * @param pkg The package (`"expo-camera"`).
 * @param name The class (`"CameraNativeModule"`).
 */
export function nativeOnly(pkg: string, name: string): Error {
  return new Error(
    `denext/expo: ${pkg}'s ${name} is native-only and unavailable on the web. ` +
      `Use ${pkg}'s JS API instead.`,
  );
}

/**
 * Expo's `CodedError` (expo-modules-core, re-exported by `expo`): an `Error` with a `code`
 * that tells errors apart without subclassing.
 */
export class CodedError extends Error {
  /** The error's code (`"ERR_UNAVAILABLE"`, …). */
  code: string;
  /** Extra details, when the thrower has any. */
  info?: unknown;

  /**
   * Create it.
   *
   * @param code The code.
   * @param message The message.
   */
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Expo's `UnavailabilityError`: a {@linkcode CodedError} (`ERR_UNAVAILABLE`) for a method or
 * property the running platform does not have. The platform is always `web` here (the
 * Capacitor shell runs the web build).
 */
export class UnavailabilityError extends CodedError {
  /**
   * Create it.
   *
   * @param moduleName The module (`"ExpoHaptics"`).
   * @param propertyName The method or property (`"impactAsync"`).
   */
  constructor(moduleName: string, propertyName: string) {
    super(
      "ERR_UNAVAILABLE",
      `The method or property ${moduleName}.${propertyName} is not available on web, are you ` +
        "sure you've linked all the native dependencies properly?",
    );
  }
}

/**
 * The `ERR_UNAVAILABLE` {@linkcode CodedError} a shim throws for a call that has no
 * implementation on this platform, as the Expo package does on a platform without it.
 *
 * @param pkg The package (`"expo-application"`).
 * @param name The call (`"getAndroidId"`).
 * @param why Where it is available, or what to use instead.
 */
export function unavailable(pkg: string, name: string, why: string): CodedError {
  return new CodedError(
    "ERR_UNAVAILABLE",
    `denext/expo: ${pkg}'s ${name} is not available here. ${why}`,
  );
}

/**
 * The pixel size of the image at `url` (through an image element), or zeros when it cannot
 * be loaded here.
 */
export function measureImage(url: string): Promise<{ width: number; height: number }> {
  const ImageCtor = (globalThis as { Image?: new () => HTMLImageElement }).Image;
  if (!ImageCtor) return Promise.resolve({ width: 0, height: 0 });
  return new Promise((resolve) => {
    const img = new ImageCtor();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve({ width: 0, height: 0 });
    img.src = url;
  });
}

/** A permission's state, as `expo-modules-core` reports it. */
export enum PermissionStatus {
  /** The user granted it. */
  GRANTED = "granted",
  /** Not asked yet. */
  UNDETERMINED = "undetermined",
  /** The user refused it. */
  DENIED = "denied",
}

/** When a permission expires: `"never"`, or a timestamp. */
export type PermissionExpiration = "never" | number;

/** A permission answer, as every Expo permission API returns it. */
export interface PermissionResponse {
  /** The state. */
  status: PermissionStatus;
  /** When it expires (always `"never"` here). */
  expires: PermissionExpiration;
  /** Whether `status` is `granted`. */
  granted: boolean;
  /** Whether asking again can still show a prompt. */
  canAskAgain: boolean;
}

/** Options for a permission hook ({@linkcode createPermissionHook}). */
export type PermissionHookOptions<Options extends object> = Options & {
  /** Read the permission on mount (default `true`). */
  get?: boolean;
  /** Request the permission on mount (default `false`). */
  request?: boolean;
};

/** A {@linkcode PermissionResponse} for `status`. */
export function permissionResponse(status: PermissionStatus): PermissionResponse {
  return {
    status,
    expires: "never",
    granted: status === PermissionStatus.GRANTED,
    canAskAgain: status !== PermissionStatus.DENIED,
  };
}

/** The Permissions API answer for `name` (`camera`, `microphone`, …), or `undetermined`. */
export async function webPermission(name: string): Promise<PermissionStatus> {
  const permissions = (globalThis as {
    navigator?: { permissions?: { query?: (d: { name: string }) => Promise<{ state: string }> } };
  }).navigator?.permissions;
  if (typeof permissions?.query !== "function") return PermissionStatus.UNDETERMINED;
  try {
    const { state } = await permissions.query({ name });
    if (state === "granted") return PermissionStatus.GRANTED;
    return state === "denied" ? PermissionStatus.DENIED : PermissionStatus.UNDETERMINED;
  } catch {
    return PermissionStatus.UNDETERMINED;
  }
}

/**
 * Ask for camera and/or microphone access the web way (`getUserMedia`, stopped at once), and
 * report the outcome.
 */
export async function requestMediaPermission(
  constraints: { video?: boolean; audio?: boolean },
): Promise<PermissionStatus> {
  const media = (globalThis as {
    navigator?: { mediaDevices?: { getUserMedia?: (c: unknown) => Promise<MediaStream> } };
  }).navigator?.mediaDevices;
  if (typeof media?.getUserMedia !== "function") return PermissionStatus.DENIED;
  try {
    const stream = await media.getUserMedia(constraints);
    for (const track of stream.getTracks()) track.stop();
    return PermissionStatus.GRANTED;
  } catch {
    return PermissionStatus.DENIED;
  }
}

/**
 * Expo's `createPermissionHook`: a hook returning `[response, request, get]` that reads (or,
 * with `request: true`, requests) the permission on mount.
 *
 * @param methods How to read and how to request the permission.
 * @returns The hook.
 */
export function createPermissionHook<P extends PermissionResponse, Options extends object>(
  methods: {
    getMethod: (options?: Options) => Promise<P>;
    requestMethod: (options?: Options) => Promise<P>;
  },
): (options?: PermissionHookOptions<Options>) => [P | null, () => Promise<P>, () => Promise<P>] {
  return function usePermission(options) {
    const [status, setStatus] = useState<P | null>(null);
    const request = useCallback(async () => {
      const next = await methods.requestMethod(options);
      setStatus(next);
      return next;
    }, []);
    const get = useCallback(async () => {
      const next = await methods.getMethod(options);
      setStatus(next);
      return next;
    }, []);
    useEffect(() => {
      if (options?.request === true) request().catch(() => {});
      else if (options?.get !== false) get().catch(() => {});
    }, []);
    return [status, request, get];
  };
}

/**
 * A permission nothing here needs: getting and requesting it answer `granted`, and its hook
 * reads that (the shims whose calls need no OS permission in a WebView).
 */
export const NOT_NEEDED_PERMISSION: {
  get: () => Promise<PermissionResponse>;
  request: () => Promise<PermissionResponse>;
  hook: (
    options?: PermissionHookOptions<object>,
  ) => [
    PermissionResponse | null,
    () => Promise<PermissionResponse>,
    () => Promise<PermissionResponse>,
  ];
} = (() => {
  const granted = () => Promise.resolve(permissionResponse(PermissionStatus.GRANTED));
  return {
    get: granted,
    request: granted,
    hook: createPermissionHook({ getMethod: granted, requestMethod: granted }),
  };
})();

/**
 * The global an app sets to its Expo app config (`app.json`'s `expo` object) before the
 * bundle runs; `expo-constants`'s `expoConfig` and `expo-updates` read it.
 */
const EXPO_CONFIG_GLOBAL = "__DENEXT_EXPO_CONFIG__";

/** The Expo app config from {@linkcode EXPO_CONFIG_GLOBAL}, or null. */
export function expoConfigGlobal(): Record<string, unknown> | null {
  const value = (globalThis as Record<string, unknown>)[EXPO_CONFIG_GLOBAL];
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : null;
}
