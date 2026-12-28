// On-demand loader for `@denext/ui` (`packages/ui/mod.ts`).
//
// `@denext/ui` sits ABOVE `@denext/denext` in the JSR DAG (lockstep-versioned, pinning this
// exact `@denext/denext` version via `./ui-host` and `./ui-kit`), so `@denext/denext` must never
// import it statically:
//   - from a checkout or compiled binary (`scripts/compile-cli.ts` embeds `packages/ui/mod.ts`),
//     `checkoutFile` resolves the workspace's `packages/ui/mod.ts` directly;
//   - from a published JSR CLI (`deno run -A jsr:@denext/denext/cli ui`), the computed specifier
//     loads `jsr:@denext/ui@<VERSION>` on demand (invisible to `deno publish`'s static dep graph).

import { checkoutFile } from "../build/checkout-file.ts";
import { VERSION } from "../version.ts";
import type { UiServer, UiServerOptions } from "./ui-wire.ts";

/** A GET against the Docker Engine API (passed to {@linkcode UiPackage.startLogsRelay}). */
export type UiEngineGet = (path: string, signal?: AbortSignal) => Promise<Response>;

/** Options for starting the stack's `dashboard-logs` relay. */
export interface UiLogsRelayOptions {
  readonly hostname?: string;
  readonly port?: number;
  readonly token: string | null;
  readonly engine: UiEngineGet;
  readonly self: string;
  readonly signal?: AbortSignal;
}

/** A running `dashboard-logs` relay. */
export interface UiLogsRelay {
  readonly port: number;
  readonly finished: Promise<void>;
}

/** The surface `denext ui`, `denext dashboard`, and `denext dashboard-logs` load from `@denext/ui`. */
export interface UiPackage {
  startUiServer(options: UiServerOptions): Promise<UiServer>;
  openBrowser(url: string): Promise<boolean>;
  relayToken(password: string): Promise<string>;
  startLogsRelay(options: UiLogsRelayOptions): UiLogsRelay;
  socketGet(socket: string): UiEngineGet;
  secretKey(dir: string): Promise<string | null>;
}

let cached: Promise<UiPackage> | undefined;

/** Resolve `@denext/ui`'s import specifier from a local checkout URL or the exact JSR sibling. */
export function resolveUiPackageSpecifier(
  local: string | null | undefined = checkoutFile("../../packages/ui/mod.ts", import.meta.url),
  version: string = VERSION,
): string {
  return local ?? ["jsr:@denext/ui@", version].join("");
}

/** Load `@denext/ui` once (local checkout / embedded binary first, else exact JSR sibling). */
export function loadUiPackage(): Promise<UiPackage> {
  if (!cached) {
    cached = import(resolveUiPackageSpecifier()) as Promise<UiPackage>;
  }
  return cached;
}
