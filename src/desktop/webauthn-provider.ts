/**
 * The app as the WebAuthn provider of its own pages: `runDesktop({ webAuthnProvider })`,
 * `setWebAuthnProvider(handler, options?)` on its result and an extension's
 * `host.setWebAuthnProvider(…)` install the handler every `navigator.credentials.create()` /
 * `.get()` a page starts reaches, in the app's windows and its embedded web views, for any relying
 * party, after the engine's own browser checks.
 *
 * The runtime contract: a Deno Desktop runtime with the hook has
 * `Deno.desktop.setWebAuthnProvider(handler | null, { platform?, conditional? })`
 * ({@linkcode runtimeHasWebAuthnProvider}), which returns whether the window backend calls it
 * (WebKitGTK, WKWebView, WebView2; never CEF). The handler gets the backend's request document
 * (`id`, `kind`, `origin`, `topOrigin`, `sameOriginWithAncestors`, `rpId`, `clientDataJSON`,
 * `clientDataHash`, `mediation`, `timeout`, the numeric `windowId` / `webviewId`, `options`) and a
 * `signal`, and answers `{ type: "credential", credential }`, `{ type: "error", name, message? }` or
 * `{ type: "fallthrough" }`. denext passes every one of those fields on unchanged and adds the
 * window's denext id (`window`) and, for a web view's page, the view's id as `createWebView`
 * reports it (`webView`).
 *
 * One provider per app: the runtime keeps one, so a later call replaces the earlier one (its
 * pending ceremonies are refused `NotAllowedError` and their `signal` aborts), whoever made it. On
 * a runtime without the hook `setWebAuthnProvider` returns `false`, nothing throws, and the pages
 * keep the engine's own WebAuthn.
 *
 * **Security.** `origin`, `topOrigin`, `rpId`, `clientDataJSON` and `clientDataHash` are the
 * engine's facts, never the page's; `options.extensions` and `options.hints` are the page's own
 * (untrusted). Nothing here logs a request, its client data or a credential, and a handler should
 * not either.
 *
 * Runtime-only (imported by `runDesktop`, never a client bundle).
 *
 * @module
 */

/**
 * A WebAuthn ceremony a page started (`navigator.credentials.create()` or `.get()`) in one of the
 * app's windows or embedded web views, as the provider's handler receives it: the runtime's
 * request (binary members unpadded base64url) with the window's denext id added.
 */
export interface DesktopWebAuthnRequest {
  /** The ceremony's id (the window backend's). */
  readonly id: number;
  /** `"create"` (a registration) or `"get"` (an authentication). */
  readonly kind: "create" | "get";
  /** The requesting document's origin, as the engine knows it (never the page's say-so). */
  readonly origin: string;
  /** The top-level document's origin. */
  readonly topOrigin: string;
  /** Every ancestor is same-origin (the backend refuses sub-frames it can't tell about). */
  readonly sameOriginWithAncestors: boolean;
  /** The relying party id the backend decided and checked against the origin. */
  readonly rpId: string;
  /** The exact `clientDataJSON` the backend built, unpadded base64url. */
  readonly clientDataJSON: string;
  /** SHA-256 of `clientDataJSON`, unpadded base64url: sign over `authenticatorData || hash`. */
  readonly clientDataHash: string;
  /**
   * The page's mediation (`"optional"` when it gave none). A `"conditional"` request arrives only
   * when the provider was installed with `conditional: true`.
   */
  readonly mediation: "optional" | "conditional" | "required" | "silent";
  /** The clamped timeout in milliseconds (`0` for a conditional request). */
  readonly timeout: number;
  /** The runtime's id of the window whose page, or whose web view, asked. */
  readonly windowId: number;
  /** The runtime's id of the web view that asked; `0` for a window's own page. */
  readonly webviewId: number;
  /**
   * That window's denext id: `"main"`, `"panel"`, or the id `windows.open` returned (what
   * `onWillNavigate`'s `event.window` names); `""` for a window the app does not track.
   */
  readonly window: string;
  /** The web view's id as `createWebView` reports it, when a web view's page asked. */
  readonly webView?: string;
  /**
   * `PublicKeyCredentialCreationOptionsJSON` (`create`) or `PublicKeyCredentialRequestOptionsJSON`
   * (`get`) with the backend's defaults filled in; binary members unpadded base64url.
   * `extensions` and `hints` are the page's own: untrusted input.
   */
  readonly options: Record<string, unknown>;
  /**
   * Aborted when the ceremony ends unanswered: the page aborted or navigated, the view closed, the
   * timeout passed, or the provider was replaced or removed. An answer after that is dropped.
   */
  readonly signal: AbortSignal;
}

/**
 * A credential the provider made: WebAuthn's `RegistrationResponseJSON` (`create`) or
 * `AuthenticationResponseJSON` (`get`), binary members unpadded base64url. The window backend checks
 * it (the RP ID hash and user presence in `authenticatorData`, the attested credential data and
 * `attestationObject` for `create`, the `signature` and a `userHandle` of at most 64 bytes for
 * `get`) and refuses one that fails as `NotAllowedError`.
 */
export interface DesktopWebAuthnCredential {
  /** `rawId`'s base64url. */
  id: string;
  /** The credential id, base64url. */
  rawId: string;
  /** Always `"public-key"`. */
  type: "public-key";
  /** `"platform"` or `"cross-platform"`. */
  authenticatorAttachment?: "platform" | "cross-platform";
  /** The authenticator's response. */
  response: {
    /** The authenticator data, base64url. */
    authenticatorData: string;
    /** `create`: the attestation object. */
    attestationObject?: string;
    /** `create`: the COSE algorithm (`-7` for ES256). */
    publicKeyAlgorithm?: number;
    /** `create`: the public key (SubjectPublicKeyInfo). */
    publicKey?: string;
    /** `create`: the transports. */
    transports?: string[];
    /** `get`: the signature. */
    signature?: string;
    /** `get`: the user handle, at most 64 bytes. */
    userHandle?: string;
    /** Other members; a `clientDataJSON`, when given, must be the request's. */
    [member: string]: unknown;
  };
  /** The client extension results. */
  clientExtensionResults: Record<string, unknown>;
  /** Other members. */
  [member: string]: unknown;
}

/**
 * The provider's answer: a credential; a WebAuthn error for the page (`name` one of
 * `NotAllowedError`, `InvalidStateError`, `NotSupportedError`, `SecurityError`, `AbortError`,
 * `ConstraintError`; any other reaches the page as `NotAllowedError`); or `fallthrough`, which hands
 * the ceremony to the window backend's own authenticators as if no provider were installed.
 */
export type DesktopWebAuthnResponse =
  | { type: "credential"; credential: DesktopWebAuthnCredential }
  | { type: "error"; name: string; message?: string }
  | { type: "fallthrough" };

/**
 * The provider's handler: it returns, or resolves with, one answer. A throw, a rejection or a value
 * of another shape answers the page `NotAllowedError` (and is not logged: it may carry the request).
 */
export type DesktopWebAuthnProviderHandler = (
  request: DesktopWebAuthnRequest,
) => DesktopWebAuthnResponse | PromiseLike<DesktopWebAuthnResponse>;

/** What the provider is, as a page sees it through `PublicKeyCredential`'s static methods. */
export interface DesktopWebAuthnProviderOptions {
  /**
   * A user-verifying platform authenticator: `isUserVerifyingPlatformAuthenticatorAvailable()`
   * resolves `true` in the pages. Set it from `authenticator.capabilities()`. Default `false`.
   */
  platform?: boolean;
  /**
   * Answer `mediation: "conditional"` requests (`isConditionalMediationAvailable()` resolves
   * `true`; without it a conditional `get` is `NotSupportedError`). Default `false`.
   */
  conditional?: boolean;
}

/** `runDesktop({ webAuthnProvider })`: the handler installed at start, with its options. */
export interface DesktopWebAuthnProviderConfig extends DesktopWebAuthnProviderOptions {
  /** The handler ({@linkcode DesktopWebAuthnProviderHandler}). */
  handler: DesktopWebAuthnProviderHandler;
}

/**
 * Install (or with `null`, remove) the app's WebAuthn provider. One per app: a later call replaces
 * the earlier, whoever made it. Returns whether the window backend calls the provider; `false` on
 * a runtime without the hook (or a backend without it, such as CEF), where the pages keep the
 * engine's own WebAuthn. Throws a `TypeError` for a handler that is neither a function nor `null`.
 */
export type DesktopSetWebAuthnProvider = (
  handler: DesktopWebAuthnProviderHandler | null,
  options?: DesktopWebAuthnProviderOptions,
) => boolean;

/** The runtime's request document, as far as it is read. */
type RuntimeWebAuthnRequest = Record<string, unknown> & {
  readonly windowId?: unknown;
  readonly webviewId?: unknown;
};

/** The slice of `Deno.desktop` the provider uses. */
interface RuntimeWebAuthnApi {
  setWebAuthnProvider?: (
    handler: ((request: RuntimeWebAuthnRequest) => unknown) | null,
    options?: DesktopWebAuthnProviderOptions,
  ) => unknown;
}

/** `Deno.desktop` of the running runtime, or `undefined`. */
function runtimeDesktop(): unknown {
  try {
    return (Deno as unknown as { desktop?: unknown }).desktop;
  } catch {
    return undefined;
  }
}

/**
 * Whether the running runtime has the WebAuthn provider hook (`Deno.desktop.setWebAuthnProvider`
 * is a function). Feature-detected; the stock runtime, a denext runtime without the hook and the
 * Deno CLI answer `false`. A runtime with the hook may still run on a window backend that never
 * calls it (CEF): `setWebAuthnProvider` returns `false` there.
 *
 * @param desktop `Deno.desktop` (default: the running runtime's).
 * @returns Whether the hook exists.
 */
export function runtimeHasWebAuthnProvider(desktop: unknown = runtimeDesktop()): boolean {
  try {
    return typeof (desktop as RuntimeWebAuthnApi | null | undefined)?.setWebAuthnProvider ===
      "function";
  } catch {
    return false;
  }
}

/** Options for {@linkcode createWebAuthnProvider}. */
export interface WebAuthnProviderHostOptions {
  /** `Deno.desktop` (default: the running runtime's, read at each call). */
  readonly desktop?: () => unknown;
  /**
   * The denext id of the window the runtime numbers `windowId` (`""` or `undefined` when it is not
   * one of the app's windows). Without it every request's `window` is `""`.
   */
  readonly windowOf?: (windowId: number) => string | undefined;
}

/** The app's provider slot (exported for tests). */
export interface WebAuthnProviderHost {
  /** {@linkcode DesktopSetWebAuthnProvider}. */
  readonly set: DesktopSetWebAuthnProvider;
  /** Whether a handler is installed now (tests). */
  installed(): boolean;
}

/** The request the handler gets: the runtime's, every field unchanged, plus the denext ids. */
function mapRequest(
  raw: RuntimeWebAuthnRequest,
  windowOf: ((windowId: number) => string | undefined) | undefined,
): DesktopWebAuthnRequest {
  const windowId = typeof raw.windowId === "number" ? raw.windowId : 0;
  const webviewId = typeof raw.webviewId === "number" ? raw.webviewId : 0;
  let window = "";
  try {
    window = windowOf?.(windowId) ?? "";
  } catch {
    window = "";
  }
  return Object.freeze({
    ...raw,
    window,
    ...(webviewId !== 0 ? { webView: String(webviewId) } : {}),
  }) as unknown as DesktopWebAuthnRequest;
}

/**
 * Create the app's WebAuthn provider slot over `Deno.desktop.setWebAuthnProvider`. `set` replaces
 * the handler (the runtime refuses the old one's pending ceremonies), and returns `false`, calling
 * nothing, on a runtime without the hook.
 *
 * @param options The runtime and how a runtime window id maps to denext's.
 * @returns The slot.
 */
export function createWebAuthnProvider(
  options: WebAuthnProviderHostOptions = {},
): WebAuthnProviderHost {
  const desktopOf = options.desktop ?? runtimeDesktop;
  let current: DesktopWebAuthnProviderHandler | null = null;
  return {
    installed: () => current !== null,
    set: (handler, providerOptions) => {
      if (handler !== null && typeof handler !== "function") {
        throw new TypeError("desktop: the WebAuthn provider must be a function or null");
      }
      const desktop = desktopOf() as RuntimeWebAuthnApi | null | undefined;
      if (!runtimeHasWebAuthnProvider(desktop)) {
        current = handler;
        return false;
      }
      const runtimeHandler = handler === null
        ? null
        : (raw: RuntimeWebAuthnRequest) => handler(mapRequest(raw, options.windowOf));
      const api = desktop as Required<RuntimeWebAuthnApi>;
      const installed =
        (providerOptions === undefined
          ? api.setWebAuthnProvider(runtimeHandler)
          : api.setWebAuthnProvider(runtimeHandler, providerOptions)) === true;
      current = handler;
      return installed;
    },
  };
}
