// Denext Cloud authentication verbs (`denext login`, `denext logout`, `denext whoami`).
// Stores scoped API tokens in `~/.config/denext/credentials.json` with `0600` permissions.

import {
  clearCloudCredentials,
  type CloudEnvGet,
  DENEXT_CLOUD_DEFAULT_API_URL,
  DenextCloudClient,
  type DevicePollResponse,
  type DeviceStartResponse,
  normalizeApiUrl,
  readCloudCredentials,
  resolveCloudAuth,
  type UserSummary,
  writeCloudCredentials,
} from "../../deploy/cloud-client.ts";
import type { CommandContext, CommandSpec } from "../command.ts";
import { commandMeta } from "../command-meta.ts";

/** Output sink for testable CLI runners. */
export interface CloudCliIo {
  readonly log: (line: string) => void;
}

/** Optional seams injected by tests into auth command runners. */
export interface CloudAuthDeps {
  readonly io?: CloudCliIo;
  readonly env?: CloudEnvGet;
  readonly fetchFn?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly openBrowser?: (url: string) => Promise<boolean>;
  readonly interactive?: boolean;
}

const consoleIo: CloudCliIo = {
  log: (line) => console.log(line),
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** OS-specific command that opens a verification URL in the user's browser. */
export function browserCommand(url: string, os: string = Deno.build.os): string[] {
  if (os === "darwin") return ["open", url];
  if (os === "windows") return ["cmd", "/c", "start", "", url];
  return ["xdg-open", url];
}

async function tryOpenBrowser(url: string): Promise<boolean> {
  try {
    const [cmd, ...args] = browserCommand(url);
    const { success } = await new Deno.Command(cmd, {
      args,
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    return success;
  } catch {
    return false;
  }
}

function formatDbStorage(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb % 1024 === 0 ? 0 : 1)} GB` : `${mb} MB`;
}

function printUserSummary(io: CloudCliIo, user: UserSummary, heading?: string): void {
  if (heading) io.log(heading);
  io.log(`  Email:        ${user.email}`);
  io.log(`  Workspace:    ${user.orgName}`);
  io.log(`  Plan:         ${user.plan}`);
  io.log(
    `  Apps quota:   ${user.limits.maxApps} app(s) (${
      user.limits.alwaysOn ? "always-on" : "sleep on idle"
    })`,
  );
  io.log(`  DB storage:   ${formatDbStorage(user.limits.dbStorageMb)}`);
  io.log(`  Cloud builds: ${user.limits.cloudBuildsPerMonth}/month`);
  io.log(
    `  Features:     domains=${user.limits.customDomains ? "yes" : "no"}, previews=${
      user.limits.previews ? "yes" : "no"
    }, ota=${user.limits.otaEnabled ? "yes" : "no"}`,
  );
}

async function saveAndReportLogin(
  ctx: CommandContext,
  io: CloudCliIo,
  env: CloudEnvGet,
  apiUrl: string,
  token: string,
  user: UserSummary,
): Promise<void> {
  const path = await writeCloudCredentials({
    token,
    apiUrl,
    email: user.email,
    orgName: user.orgName,
  }, env);
  if (ctx.global.json) {
    io.log(JSON.stringify({ ok: true, apiUrl, credentialsPath: path, user }));
    return;
  }
  printUserSummary(io, user, `Logged in to Denext Cloud (${apiUrl})`);
  io.log(`  Credentials:  ${path}`);
}

function unwrapApprovedPoll(polled: DevicePollResponse): {
  readonly token: string;
  readonly user?: UserSummary;
} {
  if (polled.status === "denied") throw new Error("Device login was denied");
  if (polled.status === "expired") {
    throw new Error("Device login code expired — run `denext login` again");
  }
  if (!polled.token) {
    throw new Error("Denext Cloud approved login without returning an API token");
  }
  return { token: polled.token, user: polled.user };
}

async function pollUntilSettled(
  client: DenextCloudClient,
  started: DeviceStartResponse,
  sleep: (ms: number) => Promise<void>,
): Promise<{ readonly token: string; readonly user?: UserSummary }> {
  const pollMs = Math.max(10, Math.round(started.interval * 1000));
  const deadline = Date.now() + Math.max(1, started.expiresIn) * 1000;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const polled = await client.pollDeviceAuth(started.deviceCode);
    if (polled.status !== "pending") return unwrapApprovedPoll(polled);
  }
  throw new Error("Device login timed out — run `denext login` again");
}

async function maybeOpenVerification(
  ctx: CommandContext,
  io: CloudCliIo,
  env: CloudEnvGet,
  deps: CloudAuthDeps,
  url: string,
): Promise<void> {
  const interactive = deps.interactive ?? Deno.stdin.isTerminal();
  if (!interactive || env("DENEXT_CLOUD_NO_OPEN") === "1") return;
  const opener = deps.openBrowser ?? tryOpenBrowser;
  if (await opener(url) && !ctx.global.json) {
    io.log("  Opened browser for device authorization...");
  }
}

/** Run `denext login [--api-url <url>] [--token <token>]`. */
export async function runLogin(ctx: CommandContext, deps: CloudAuthDeps = {}): Promise<void> {
  const io = deps.io ?? consoleIo;
  const env = deps.env ?? ((k: string) => Deno.env.get(k));
  const stored = await readCloudCredentials(env);
  const flagUrl = typeof ctx.flags["api-url"] === "string" ? ctx.flags["api-url"] : undefined;
  const apiUrl = normalizeApiUrl(
    flagUrl ?? env("DENEXT_CLOUD_URL") ?? stored?.apiUrl ?? DENEXT_CLOUD_DEFAULT_API_URL,
  );
  const directToken = typeof ctx.flags.token === "string" ? ctx.flags.token.trim() : undefined;

  if (directToken) {
    const authed = new DenextCloudClient({ apiUrl, token: directToken, fetchFn: deps.fetchFn });
    await saveAndReportLogin(ctx, io, env, apiUrl, directToken, await authed.whoami());
    return;
  }

  const client = new DenextCloudClient({ apiUrl, fetchFn: deps.fetchFn });
  const started = await client.startDeviceAuth();
  if (!ctx.global.json) {
    io.log(`\n  Sign in to Denext Cloud (${apiUrl})\n`);
    io.log(`  Verification code: ${started.userCode}`);
    io.log(`  Verification URL:  ${started.verificationUriComplete}\n`);
  }
  await maybeOpenVerification(ctx, io, env, deps, started.verificationUriComplete);

  const approved = await pollUntilSettled(client, started, deps.sleep ?? defaultSleep);
  const authed = new DenextCloudClient({ apiUrl, token: approved.token, fetchFn: deps.fetchFn });
  const user = approved.user ?? await authed.whoami();
  await saveAndReportLogin(ctx, io, env, apiUrl, approved.token, user);
}

/** Run `denext logout`. */
export async function runLogout(ctx: CommandContext, deps: CloudAuthDeps = {}): Promise<void> {
  const io = deps.io ?? consoleIo;
  const env = deps.env ?? ((k: string) => Deno.env.get(k));
  const stored = await readCloudCredentials(env);
  if (stored) {
    const client = new DenextCloudClient({
      apiUrl: stored.apiUrl,
      token: stored.token,
      fetchFn: deps.fetchFn,
    });
    await client.logout().catch(() => {});
  }
  const removed = await clearCloudCredentials(env);
  if (ctx.global.json) {
    io.log(JSON.stringify({ ok: true, removed }));
    return;
  }
  io.log(
    removed
      ? "Logged out of Denext Cloud."
      : "Not currently logged in to Denext Cloud (no credentials file found).",
  );
}

/** Run `denext whoami`. */
export async function runWhoami(ctx: CommandContext, deps: CloudAuthDeps = {}): Promise<void> {
  const io = deps.io ?? consoleIo;
  const env = deps.env ?? ((k: string) => Deno.env.get(k));
  const auth = await resolveCloudAuth({ env });
  if (!auth.token) {
    throw new Error("Not logged in to Denext Cloud — run `denext login`");
  }
  const client = new DenextCloudClient({
    apiUrl: auth.apiUrl,
    token: auth.token,
    fetchFn: deps.fetchFn,
  });
  const user = await client.whoami();
  if (ctx.global.json) {
    io.log(JSON.stringify({ apiUrl: auth.apiUrl, user }));
    return;
  }
  printUserSummary(io, user, `Denext Cloud (${auth.apiUrl})`);
}

/** Run a Denext Cloud CLI verb handler, printing errors to stderr and exiting 1. */
export async function execCloudVerb(verb: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    console.error(`denext ${verb}: ${err instanceof Error ? err.message : String(err)}`);
    Deno.exit(1);
  }
}

export const loginCommand: CommandSpec = {
  ...commandMeta("login"),
  run: (ctx) => execCloudVerb("login", () => runLogin(ctx)),
};

export const logoutCommand: CommandSpec = {
  ...commandMeta("logout"),
  run: (ctx) => execCloudVerb("logout", () => runLogout(ctx)),
};

export const whoamiCommand: CommandSpec = {
  ...commandMeta("whoami"),
  run: (ctx) => execCloudVerb("whoami", () => runWhoami(ctx)),
};
