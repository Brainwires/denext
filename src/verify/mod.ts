// Public entrypoint for `denext verify` and `denext_verify`.

import { CdpConnection, type DevtoolsTarget, pickPage } from "../profile/android.ts";
import { type CheckOptions, type DomSnapshot, runDomChecks } from "./checks.ts";
import { type VerifyCdpClient, verifyMatrix, type VerifyMatrixOptions } from "./cdp.ts";
import {
  buildVerifyReport,
  formatVerifyJson,
  formatVerifyText,
  type VerifyReport,
  type VerifyVariant,
} from "./report.ts";

export * from "./contrast.ts";
export * from "./checks.ts";
export * from "./cdp.ts";
export * from "./report.ts";

/** Options for the top-level `verify()` orchestrator. */
export interface VerifyOptions extends CheckOptions {
  /** Target URLs to audit in a browser / CDP endpoint. */
  readonly urls?: readonly string[];
  /** Explicit CDP WebSocket (`ws://...`) or HTTP DevTools (`http://127.0.0.1:9222`) endpoint. */
  readonly cdpUrl?: string;
  /** Pre-injected CDP client (used by tests or shared driver sessions). */
  readonly client?: VerifyCdpClient;
  /** Direct serialized DOM snapshot(s) to audit without launching a browser. */
  readonly snapshot?: DomSnapshot;
  /** Color schemes to emulate (default: `["light", "dark"]`). */
  readonly colorSchemes?: readonly ("light" | "dark")[];
  /** Viewport widths in CSS px (default: `[390, 768, 1280]`). */
  readonly widths?: readonly number[];
  /** Text scale multipliers (default: `[1, 1.5]`). */
  readonly textScales?: readonly number[];
  /** Viewport height override in CSS px. */
  readonly height?: number;
  /** Per-command CDP timeout in ms (default: 30_000). */
  readonly timeoutMs?: number;
}

/** Resolve an `http://host:port` DevTools endpoint into its first free page `ws://` URL. */
async function resolveCdpWsUrl(endpoint: string, timeoutMs: number): Promise<string> {
  if (endpoint.startsWith("ws://") || endpoint.startsWith("wss://")) return endpoint;
  const base = endpoint.replace(/\/+$/, "");
  const res = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`denext verify: ${base}/json/list answered ${res.status}`);
  const targets = await res.json() as DevtoolsTarget[];
  const page = pickPage(targets);
  return page.webSocketDebuggerUrl!;
}

/**
 * Audit a single pre-captured {@linkcode DomSnapshot} without needing a browser or CDP connection.
 */
export function verifySnapshot(
  snapshot: DomSnapshot,
  options: CheckOptions & {
    colorScheme?: "light" | "dark";
    textScale?: number;
  } = {},
): VerifyReport {
  const findings = runDomChecks(snapshot, options);
  const variant: VerifyVariant = {
    url: snapshot.url,
    colorScheme: options.colorScheme ?? "light",
    width: snapshot.viewport.width,
    height: snapshot.viewport.height,
    textScale: options.textScale ?? 1,
  };
  return buildVerifyReport([
    {
      variant,
      findings,
      passed: findings.every((f) => f.severity !== "error"),
    },
  ]);
}

/**
 * Run verification against either a pre-captured `snapshot`, a provided CDP `client`, a remote
 * `cdpUrl`, or a freshly launched managed headless Chromium browser.
 */
export async function verifyApp(options: VerifyOptions): Promise<VerifyReport> {
  if (options.snapshot) {
    return verifySnapshot(options.snapshot, options);
  }
  const urls = options.urls?.filter(Boolean) ?? [];
  if (urls.length === 0) {
    throw new Error("denext verify: provide at least one URL (or a DOM snapshot) to verify.");
  }
  const matrixOpts: VerifyMatrixOptions = {
    ...options,
    urls,
  };
  if (options.client) {
    return await verifyMatrix(options.client, matrixOpts);
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (options.cdpUrl) {
    const wsUrl = await resolveCdpWsUrl(options.cdpUrl, timeoutMs);
    const conn = await CdpConnection.open(wsUrl, timeoutMs);
    try {
      return await verifyMatrix(conn, matrixOpts);
    } finally {
      conn.close();
    }
  }

  // Fallback: launch a managed headless Chromium browser lazily so non-browser paths never load astral.
  const { launchManagedBrowser } = await import("../profile/browser.ts");
  const browser = await launchManagedBrowser();
  try {
    const page = await browser.newPage("about:blank");
    const bindings = page.unsafelyGetCelestialBindings() as unknown as Record<
      string,
      Record<string, (params?: unknown) => Promise<unknown>>
    >;
    const client: VerifyCdpClient = {
      send: <T = Record<string, unknown>>(method: string, params?: unknown) => {
        const [domain, command] = method.split(".");
        const fn = bindings[domain]?.[command];
        if (typeof fn !== "function") {
          return Promise.reject(new Error(`denext verify: unsupported CDP method "${method}"`));
        }
        return fn(params) as Promise<T>;
      },
    };
    return await verifyMatrix(client, matrixOpts);
  } finally {
    await browser.close();
  }
}

export { formatVerifyJson, formatVerifyText };
