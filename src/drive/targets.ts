// Target resolution for `denext drive <web|desktop|android|ios>`:
//   - web:     CDP WebSocket URL or local Chromium DevTools endpoint (`/json/list`)
//   - desktop: Deno Desktop `--inspect-renderer` CEF/WebView2 CDP endpoint
//   - android: `adb forward` to `@webview_devtools_remote_<pid>` (reusing `src/profile/android.ts`)
//   - ios:     WebKit Inspector / `ios-webkit-debug-proxy` endpoint adapter

import { adbDevices } from "../build/mobile-inspect.ts";
import {
  type AdbRunner,
  adbRunner,
  assertAndroidPackage,
  devtoolsSockets,
  type DevtoolsTarget,
  pickPage,
} from "../profile/android.ts";

/** Supported `denext drive` targets. */
export type DriveTarget = "web" | "desktop" | "android" | "ios";

/** All valid `denext drive` targets. */
export const DRIVE_TARGETS: readonly DriveTarget[] = ["web", "desktop", "android", "ios"];

/** Options for resolving a drive target into an attachable debugger endpoint. */
export interface TargetResolveOptions {
  readonly target: DriveTarget;
  /** Explicit `ws://` / `wss://` or `http://host:port` DevTools endpoint. */
  readonly cdpUrl?: string;
  /** Debugging port override (defaults: web=9222, desktop=9223, ios=9221). */
  readonly port?: number;
  /** Android adb device serial (`--device`). */
  readonly serial?: string;
  /** Android application package id (`--package`). */
  readonly package?: string;
  /** HTTP/adb discovery timeout in ms (default: 15_000). */
  readonly timeoutMs?: number;
}

/** Injectable I/O dependencies for hermetic unit tests. */
export interface TargetResolveDeps {
  readonly fetch?: typeof fetch;
  readonly adb?: AdbRunner;
  readonly env?: (name: string) => string | undefined;
}

/** Resolved debugger endpoint ready for `WebSocketCdpTransport.open()`. */
export interface ResolvedDriveTarget {
  readonly target: DriveTarget;
  readonly wsUrl: string;
  readonly protocol: "cdp" | "webkit";
  readonly label: string;
  readonly pageUrl?: string;
  readonly cleanup?: () => Promise<void>;
}

/** Validate a user-supplied target token. */
export function isDriveTarget(value: string): value is DriveTarget {
  return (DRIVE_TARGETS as readonly string[]).includes(value);
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "::1", "localhost"]);
const CDP_INPUT_PROTOCOLS = new Set(["http:", "ws:", "wss:"]);
const CDP_WS_PROTOCOLS = new Set(["ws:", "wss:"]);

/** Validate that a debugger URL uses an allowed protocol and targets a loopback host. */
function assertLoopbackDebuggerUrl(
  raw: string,
  allowedProtocols: ReadonlySet<string>,
  label: string,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`denext drive: invalid ${label} URL ${JSON.stringify(raw)}`);
  }
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new Error(
      `denext drive: ${label} must use ${
        [...allowedProtocols].join(" / ")
      } (got ${parsed.protocol})`,
    );
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `denext drive: ${label} must target a loopback host (127.0.0.1, ::1, or localhost), got ${
        JSON.stringify(parsed.hostname)
      }`,
    );
  }
  return parsed;
}

async function resolveHttpTargets(
  baseUrl: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  paths: readonly string[] = ["/json/list", "/json"],
): Promise<DevtoolsTarget[]> {
  const clean = baseUrl.replace(/\/+$/, "");
  let lastError = "";
  for (const p of paths) {
    try {
      const res = await fetchFn(`${clean}${p}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        lastError = `${clean}${p} answered HTTP ${res.status}`;
        continue;
      }
      const data = await res.json();
      if (Array.isArray(data)) return data as DevtoolsTarget[];
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(lastError || `could not list targets at ${clean}`);
}

function rewriteWsHostPort(wsUrl: string, host: string, port: number): string {
  const url = new URL(wsUrl);
  url.hostname = host;
  url.port = String(port);
  return url.href;
}

async function resolveWebTarget(
  opts: TargetResolveOptions,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<ResolvedDriveTarget> {
  if (opts.cdpUrl) {
    const parsed = assertLoopbackDebuggerUrl(opts.cdpUrl, CDP_INPUT_PROTOCOLS, "cdpUrl");
    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
      return { target: "web", wsUrl: opts.cdpUrl, protocol: "cdp", label: `web (${opts.cdpUrl})` };
    }
  }
  const base = opts.cdpUrl ?? `http://127.0.0.1:${opts.port ?? 9222}`;
  let page: DevtoolsTarget;
  try {
    const targets = await resolveHttpTargets(base, fetchFn, timeoutMs);
    page = pickPage(targets);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `denext drive web: could not attach to ${base} (${detail}). ` +
        "Start Chromium with `--remote-debugging-port=9222` or pass `--cdp-url <ws://...|http://...>`.",
    );
  }
  assertLoopbackDebuggerUrl(page.webSocketDebuggerUrl!, CDP_WS_PROTOCOLS, "webSocketDebuggerUrl");
  return {
    target: "web",
    wsUrl: page.webSocketDebuggerUrl!,
    protocol: "cdp",
    label: `web (${page.url || base})`,
    pageUrl: page.url,
  };
}

async function resolveDesktopTarget(
  opts: TargetResolveOptions,
  fetchFn: typeof fetch,
  envFn: (name: string) => string | undefined,
  timeoutMs: number,
): Promise<ResolvedDriveTarget> {
  const raw = opts.cdpUrl ?? envFn("DENEXT_DESKTOP_CDP_URL");
  if (raw) {
    const parsed = assertLoopbackDebuggerUrl(raw, CDP_INPUT_PROTOCOLS, "cdpUrl");
    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
      return { target: "desktop", wsUrl: raw, protocol: "cdp", label: `desktop (${raw})` };
    }
  }
  const base = raw ?? `http://127.0.0.1:${opts.port ?? 9223}`;
  let page: DevtoolsTarget;
  try {
    const targets = await resolveHttpTargets(base, fetchFn, timeoutMs);
    page = pickPage(targets);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `denext drive desktop: no CEF/WebView2 renderer inspector found at ${base} (${detail}). ` +
        "Launch your desktop app with `denext desktop dev --inspect-renderer=9223` or pass `--cdp-url`.",
    );
  }
  assertLoopbackDebuggerUrl(page.webSocketDebuggerUrl!, CDP_WS_PROTOCOLS, "webSocketDebuggerUrl");
  return {
    target: "desktop",
    wsUrl: page.webSocketDebuggerUrl!,
    protocol: "cdp",
    label: `desktop (${page.url || base})`,
    pageUrl: page.url,
  };
}

type CheckedAdbRun = (args: readonly string[]) => Promise<string>;

function createCheckedAdbRun(runAdb: AdbRunner): CheckedAdbRun {
  return async (args: readonly string[]): Promise<string> => {
    const out = await runAdb(args);
    if (out.code !== 0) {
      const why = (out.stderr || out.stdout).trim();
      throw new Error(
        `denext drive android: \`adb ${args.join(" ")}\` failed${why ? `: ${why}` : ""}`,
      );
    }
    return out.stdout;
  };
}

async function selectAndroidSerial(
  run: CheckedAdbRun,
  requestedSerial: string | undefined,
): Promise<string> {
  const { ready, unauthorized } = adbDevices(await run(["devices"]));
  if (requestedSerial) {
    if (ready.includes(requestedSerial)) return requestedSerial;
    const why = unauthorized.includes(requestedSerial) ? "is unauthorized" : "is not attached";
    throw new Error(`denext drive android: device ${requestedSerial} ${why}.`);
  }
  if (ready.length === 1) return ready[0];
  if (ready.length === 0) {
    throw new Error(
      "denext drive android: adb sees no ready device. Connect one with USB debugging enabled or start an emulator.",
    );
  }
  throw new Error(
    `denext drive android: ${ready.length} devices attached (${
      ready.join(", ")
    }); specify --device <serial>.`,
  );
}

async function selectAndroidWebViewSocket(
  run: CheckedAdbRun,
  runAdb: AdbRunner,
  serial: string,
  pkg: string | undefined,
): Promise<string> {
  const sockets = devtoolsSockets(await run(["-s", serial, "shell", "cat", "/proc/net/unix"]))
    .filter((s) => /^webview_devtools_remote_\d+$/.test(s));

  if (pkg) {
    const pidOut = await runAdb(["-s", serial, "shell", "pidof", pkg]);
    const pid = pidOut.code === 0 ? pidOut.stdout.trim().split(/\s+/)[0] : "";
    if (!pid) throw new Error(`denext drive android: ${pkg} is not running on ${serial}.`);
    const socket = `webview_devtools_remote_${pid}`;
    if (!sockets.includes(socket)) {
      throw new Error(
        `denext drive android: ${pkg} (pid ${pid}) has no debuggable WebView socket.`,
      );
    }
    return socket;
  }
  if (sockets.length === 1) return sockets[0];
  if (sockets.length === 0) {
    throw new Error(`denext drive android: no debuggable WebView running on ${serial}.`);
  }
  throw new Error(
    `denext drive android: multiple debuggable WebViews (${
      sockets.join(", ")
    }); pass --package <appId>.`,
  );
}

async function forwardAndroidWebViewPort(
  run: CheckedAdbRun,
  serial: string,
  socket: string,
): Promise<number> {
  const portStr = (await run(["-s", serial, "forward", "tcp:0", `localabstract:${socket}`])).trim();
  const port = Number(portStr);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`denext drive android: adb forward returned invalid port "${portStr}".`);
  }
  return port;
}

async function resolveAndroidTarget(
  opts: TargetResolveOptions,
  fetchFn: typeof fetch,
  runAdb: AdbRunner,
  timeoutMs: number,
): Promise<ResolvedDriveTarget> {
  if (opts.cdpUrl) {
    const parsed = assertLoopbackDebuggerUrl(opts.cdpUrl, CDP_INPUT_PROTOCOLS, "cdpUrl");
    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
      return {
        target: "android",
        wsUrl: opts.cdpUrl,
        protocol: "cdp",
        label: `android (${opts.cdpUrl})`,
      };
    }
  }
  if (opts.package !== undefined) assertAndroidPackage(opts.package);

  const run = createCheckedAdbRun(runAdb);
  const serial = await selectAndroidSerial(run, opts.serial);
  const socket = await selectAndroidWebViewSocket(run, runAdb, serial, opts.package);
  const port = await forwardAndroidWebViewPort(run, serial, socket);
  const cleanup = async () => {
    await runAdb(["-s", serial, "forward", "--remove", `tcp:${port}`]).catch(() => {});
  };

  try {
    const targets = await resolveHttpTargets(`http://127.0.0.1:${port}`, fetchFn, timeoutMs, [
      "/json/list",
    ]);
    const page = pickPage(targets);
    assertLoopbackDebuggerUrl(page.webSocketDebuggerUrl!, CDP_WS_PROTOCOLS, "webSocketDebuggerUrl");
    return {
      target: "android",
      wsUrl: rewriteWsHostPort(page.webSocketDebuggerUrl!, "127.0.0.1", port),
      protocol: "cdp",
      label: `android (${serial}/${socket})`,
      pageUrl: page.url,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function resolveIosTarget(
  opts: TargetResolveOptions,
  fetchFn: typeof fetch,
  envFn: (name: string) => string | undefined,
  timeoutMs: number,
): Promise<ResolvedDriveTarget> {
  const raw = opts.cdpUrl ?? envFn("DENEXT_IOS_INSPECTOR_URL");
  if (raw) {
    const parsed = assertLoopbackDebuggerUrl(raw, CDP_INPUT_PROTOCOLS, "cdpUrl");
    if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
      return { target: "ios", wsUrl: raw, protocol: "webkit", label: `ios (${raw})` };
    }
  }
  const base = raw ?? `http://127.0.0.1:${opts.port ?? 9221}`;
  let first: DevtoolsTarget | undefined;
  try {
    const targets = await resolveHttpTargets(base, fetchFn, timeoutMs, ["/json", "/json/list"]);
    first = targets.find((t) => typeof t.webSocketDebuggerUrl === "string") ??
      targets.find((t) => typeof (t as { url?: string }).url === "string");
    if (!first?.webSocketDebuggerUrl) {
      throw new Error("no inspectable iOS WebKit page with webSocketDebuggerUrl found");
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `denext drive ios: WebKit inspector bridge not reachable at ${base} (${detail}). ` +
        "Start `ios_webkit_debug_proxy -c null:9221,:9222-9322` (with Web Inspector enabled on " +
        "iOS Simulator/device) or pass `--cdp-url <ws://...>`.",
    );
  }
  assertLoopbackDebuggerUrl(first.webSocketDebuggerUrl, CDP_WS_PROTOCOLS, "webSocketDebuggerUrl");
  return {
    target: "ios",
    wsUrl: first.webSocketDebuggerUrl,
    protocol: "webkit",
    label: `ios (${first.url || base})`,
    pageUrl: first.url,
  };
}

/** Resolve any `denext drive` target (`web`, `desktop`, `android`, `ios`) to its debugger endpoint. */
export async function resolveDriveTarget(
  options: TargetResolveOptions,
  deps: TargetResolveDeps = {},
): Promise<ResolvedDriveTarget> {
  const fetchFn = deps.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const envFn = deps.env ?? ((k: string) => {
    try {
      return Deno.env.get(k);
    } catch {
      return undefined;
    }
  });

  switch (options.target) {
    case "web":
      return await resolveWebTarget(options, fetchFn, timeoutMs);
    case "desktop":
      return await resolveDesktopTarget(options, fetchFn, envFn, timeoutMs);
    case "android":
      return await resolveAndroidTarget(options, fetchFn, deps.adb ?? adbRunner(), timeoutMs);
    case "ios":
      return await resolveIosTarget(options, fetchFn, envFn, timeoutMs);
  }
}
