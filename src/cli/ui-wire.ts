// Wire-level constants, CSRF derivation and structural server contracts shared between the core
// CLI / MCP bridge / `denext/ui-kit` and `@denext/ui` (`packages/ui/`), kept free of UI server
// code so core never statically imports `@denext/ui`.

import { encodeBase64Url } from "@std/encoding/base64url";

/** The port `denext ui` listens on unless `--port` says otherwise. */
export const DEFAULT_UI_PORT = 5177;

/** The port the stack's `dashboard-logs` relay listens on unless told otherwise. */
export const DEFAULT_RELAY_PORT = 3101;

/** The shortest password the dashboard accepts (what `denext stack passwd` requires). */
export const DASH_MIN_PASSWORD = 12;

/** The cookie the session secret is parked in after the `?t=` handshake. */
export const UI_COOKIE = "denext_ui_token";

/** The header a JSON (non-form) mutation carries its CSRF token in. */
export const UI_CSRF_HEADER = "x-denext-ui-csrf";

/** The hidden form field a no-JS mutation carries its CSRF token in. */
export const UI_CSRF_FIELD = "_csrf";

/** Options for the stack's dashboard password gate (`denext dashboard`). */
export interface DashboardOptions {
  /** The dashboard password (`DASHBOARD_PASSWORD`); `null` or too short locks the dashboard. */
  readonly password: string | null;
  /**
   * Public origins the dashboard is also reached at, behind a reverse proxy
   * (`https://dash.example.com`): their hosts pass the Host check, and a mutation's `Origin`
   * must be the configured origin for its host.
   */
  readonly origins?: readonly string[];
}

/** Where the stack's `dashboard-logs` relay lives, and the bearer token it accepts. */
export interface RelayConfig {
  /** The relay's base URL (`http://logs:3101`). */
  readonly url: string;
  /** The bearer token (derived from `DASHBOARD_PASSWORD`). */
  readonly token: string;
}

/** Where the running app is, and the key its admin endpoint wants. */
export interface AppTarget {
  /** Its origin (`http://web:3000`). */
  readonly url: string;
  /** The secret key, when one is known (else the admin endpoint is not asked). */
  readonly key: string | null;
}

/** Options for starting the project-management UI or stack dashboard server. */
export interface UiServerOptions {
  /** The project directory the UI manages. */
  readonly dir: string;
  /** First port to try (default {@linkcode DEFAULT_UI_PORT}); `0` picks a free one. */
  readonly port?: number;
  /**
   * The port is an explicit requirement (the user passed `--port`): fail with a clear error when
   * it is taken instead of quietly serving on the next one up. Without it the default port falls
   * forward through at most ten ports.
   */
  readonly strictPort?: boolean;
  /** An explicit session token (`--token`); a fresh 256-bit one is minted when omitted. */
  readonly token?: string;
  /** `--read-only`: refuse every mutation with a `403`. */
  readonly readOnly?: boolean;
  /**
   * `denext ui --offline`: nothing the UI starts reaches the network. No JSR search; every
   * denext-CLI child (the commands listing, verb runs, doctor) runs `--deny-net --cached-only`
   * and `deno install` runs `--cached-only`; `deno task`, `/dev`'s `denext dev` and plugin
   * add/remove are refused with a `503`.
   */
  readonly offline?: boolean;
  /** Aborting this stops accepting and drains in-flight requests. */
  readonly signal?: AbortSignal;
  /** `--ui-dev`: watch `packages/ui/**` and push a reload to every open page. */
  readonly uiDev?: boolean;
  /**
   * Serve as the stack's dashboard (`denext dashboard`): the Database section only, behind the
   * dashboard password instead of a launch token.
   */
  readonly dashboard?: DashboardOptions;
  /**
   * The address to bind — the dashboard's alone (`--host`); `denext ui` always binds
   * `127.0.0.1`.
   */
  readonly hostname?: string;
  /** The stack's `dashboard-logs` relay, for the Logs page. */
  readonly logs?: RelayConfig;
  /** The running app the dashboard reads (realtime, functions, health). */
  readonly app?: AppTarget;
}

/** A running UI server. */
export interface UiServer {
  /**
   * The URL to open, carrying the single-use `?t=` handshake. Always `http://127.0.0.1:<port>`,
   * never `localhost`: a cookie set on `localhost` is sent to every other local server on that
   * name, so the UI's session lives on the address only it is opened at.
   */
  readonly url: string;
  /** The bound port. */
  readonly port: number;
  /** The bound hostname (always loopback). */
  readonly hostname: string;
  /** The launch token (the `?t=` value; the session cookie is a separate secret). */
  readonly token: string;
  /** Resolves once the server has stopped and drained. */
  readonly finished: Promise<void>;
  /**
   * Stop accepting, drain in-flight requests, and release the port.
   *
   * @returns Resolves when the port is free.
   */
  shutdown(): Promise<void>;
}

/**
 * The CSRF token for a session: HMAC-SHA256 of the literal `"csrf"` under the cookie secret.
 * Deriving (rather than minting a third random value) keeps the pair inseparable, so the cookie
 * is the only secret a session has to reason about — the launch token is spent at the handshake
 * and takes part in nothing after it.
 *
 * @param secret The cookie secret.
 * @returns The derived CSRF token (base64url).
 */
export async function deriveCsrf(secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret) as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode("csrf") as BufferSource,
  );
  return encodeBase64Url(new Uint8Array(sig));
}
