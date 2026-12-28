// Denext Cloud operational CLI verbs (`denext env`, `denext logs`, `denext domains`), plus
// cloud-backed helpers wired into `denext db`, `denext build --cloud`, and `denext ota publish --cloud`.

import { join, resolve } from "@std/path";
import {
  CLOUD_BUILD_TARGETS,
  type CloudBuildTarget,
  type CloudEnvGet,
  DenextCloudClient,
  packSourceTarGz,
  resolveCloudAuth,
  sha256HexBytes,
} from "../../deploy/cloud-client.ts";
import { appName } from "../../deploy/presets/shared.ts";
import { VERSION } from "../../version.ts";
import type { CommandContext, CommandSpec } from "../command.ts";
import { commandMeta } from "../command-meta.ts";
import { type CloudCliIo, execCloudVerb } from "./cloud-auth.ts";

/** Optional seams injected by tests into operational command runners. */
export interface CloudOpsDeps {
  readonly io?: CloudCliIo;
  readonly env?: CloudEnvGet;
  readonly fetchFn?: typeof fetch;
}

const consoleIo: CloudCliIo = {
  log: (line) => console.log(line),
};

function stringFlag(ctx: CommandContext, name: string): string | undefined {
  const value = ctx.flags[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function resolveCloudAppSlug(ctx: CommandContext, dir?: string): string {
  const explicit = stringFlag(ctx, "app");
  const root = dir ?? resolve(ctx.global.cwd ?? ".");
  return appName(explicit, root);
}

async function resolveClientOpts(deps: CloudOpsDeps) {
  const env = deps.env ?? ((k: string) => Deno.env.get(k));
  const auth = await resolveCloudAuth({ env });
  if (!auth.token) {
    throw new Error(
      "Not logged in to Denext Cloud — run `denext login` (or set DENEXT_CLOUD_TOKEN)",
    );
  }
  return { apiUrl: auth.apiUrl, token: auth.token, fetchFn: deps.fetchFn };
}

function requireHost(ctx: CommandContext, verb: string): string {
  const host = ctx.positionals[1];
  if (!host) {
    throw new Error(`pass a domain hostname, e.g. \`denext domains ${verb} app.example.com\``);
  }
  return host;
}

// -----------------------------------------------------------------------------
// `denext env ls | set KEY=VALUE | rm KEY [--app <slug>]`
// -----------------------------------------------------------------------------

async function envLs(
  ctx: CommandContext,
  io: CloudCliIo,
  slug: string,
  deps: CloudOpsDeps,
): Promise<void> {
  const client = new DenextCloudClient(await resolveClientOpts(deps));
  const vars = await client.listEnv(slug);
  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, env: vars }));
    return;
  }
  if (vars.length === 0) {
    io.log(`No environment variables set for ${slug}.`);
    return;
  }
  for (const item of vars) io.log(`  ${item.key.padEnd(28)} updated ${item.updatedAt}`);
}

async function envSet(
  ctx: CommandContext,
  io: CloudCliIo,
  slug: string,
  deps: CloudOpsDeps,
): Promise<void> {
  const pairs = ctx.positionals.slice(1);
  if (pairs.length === 0) {
    throw new Error("pass one or more KEY=VALUE arguments, e.g. `denext env set API_KEY=secret`");
  }
  const client = new DenextCloudClient(await resolveClientOpts(deps));
  const results = [];
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new Error(`invalid assignment "${pair}" (expected KEY=VALUE)`);
    results.push(await client.setEnv(slug, pair.slice(0, eq).trim(), pair.slice(eq + 1)));
  }
  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, updated: results }));
    return;
  }
  for (const item of results) io.log(`  set ${item.key} on ${slug}`);
}

async function envRm(
  ctx: CommandContext,
  io: CloudCliIo,
  slug: string,
  deps: CloudOpsDeps,
): Promise<void> {
  const key = ctx.positionals[1];
  if (!key) throw new Error("pass the variable name to remove, e.g. `denext env rm API_KEY`");
  const client = new DenextCloudClient(await resolveClientOpts(deps));
  await client.deleteEnv(slug, key);
  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, removed: key }));
    return;
  }
  io.log(`  removed ${key} from ${slug}`);
}

/** Run `denext env ls | set KEY=VALUE | rm KEY [--app <slug>]`. */
export async function runEnv(ctx: CommandContext, deps: CloudOpsDeps = {}): Promise<void> {
  const io = deps.io ?? consoleIo;
  const action = ctx.positionals[0] ?? "ls";
  const slug = resolveCloudAppSlug(ctx);
  if (action === "ls") return await envLs(ctx, io, slug, deps);
  if (action === "set") return await envSet(ctx, io, slug, deps);
  if (action === "rm") return await envRm(ctx, io, slug, deps);
  throw new Error(`unknown action "${action}" (expected: ls, set, rm)`);
}

// -----------------------------------------------------------------------------
// `denext logs [--follow] [--deployment <id>] [--app <slug>]`
// -----------------------------------------------------------------------------

/** Run `denext logs [--follow] [--deployment <id>] [--app <slug>]`. */
export async function runLogs(ctx: CommandContext, deps: CloudOpsDeps = {}): Promise<void> {
  const io = deps.io ?? consoleIo;
  const slug = resolveCloudAppSlug(ctx);
  const client = new DenextCloudClient(await resolveClientOpts(deps));
  let deploymentId = stringFlag(ctx, "deployment");

  if (!deploymentId) {
    const deployments = await client.listDeployments(slug);
    if (deployments.length === 0) throw new Error(`no deployments found for "${slug}"`);
    deploymentId = deployments[0].id;
  }

  const follow = ctx.flags.follow === true;
  if (ctx.global.json) {
    const result = await client.streamDeploymentLogs(deploymentId, () => {});
    io.log(JSON.stringify({ app: slug, deploymentId, follow, ...result }));
    return;
  }

  if (follow) io.log(`Streaming logs for ${slug} (${deploymentId})...`);
  const result = await client.streamDeploymentLogs(deploymentId, (line) => io.log(line));
  if (result.lines.length === 0) {
    io.log(`(no log output for deployment ${deploymentId}; status: ${result.status})`);
  }
}

// -----------------------------------------------------------------------------
// `denext domains ls | add <host> | verify <host> | rm <host> [--app <slug>]`
// -----------------------------------------------------------------------------

async function domainsLs(
  ctx: CommandContext,
  io: CloudCliIo,
  slug: string,
  deps: CloudOpsDeps,
): Promise<void> {
  const client = new DenextCloudClient(await resolveClientOpts(deps));
  const domains = await client.listDomains(slug);
  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, domains }));
    return;
  }
  if (domains.length === 0) {
    io.log(`No custom domains configured for ${slug}.`);
    return;
  }
  for (const d of domains) {
    const state = d.verified ? "verified" : `pending TXT ${d.txtRecordName}=${d.verificationToken}`;
    io.log(`  ${d.hostname.padEnd(32)} ${state}`);
  }
}

async function domainsAdd(
  ctx: CommandContext,
  io: CloudCliIo,
  slug: string,
  deps: CloudOpsDeps,
): Promise<void> {
  const host = requireHost(ctx, "add");
  const client = new DenextCloudClient(await resolveClientOpts(deps));
  const domain = await client.addDomain(slug, host);
  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, domain }));
    return;
  }
  io.log(`  Added ${domain.hostname} to ${slug}`);
  io.log(`  Add DNS TXT record: ${domain.txtRecordName} = ${domain.verificationToken}`);
  io.log(`  Then run: denext domains verify ${domain.hostname} --app ${slug}`);
}

async function domainsVerify(
  ctx: CommandContext,
  io: CloudCliIo,
  slug: string,
  deps: CloudOpsDeps,
): Promise<void> {
  const host = requireHost(ctx, "verify");
  const client = new DenextCloudClient(await resolveClientOpts(deps));
  const domain = await client.verifyDomain(slug, host);
  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, domain, verified: domain.verified }));
    return;
  }
  io.log(`  Verified ${domain.hostname} for ${slug}.`);
}

async function domainsRm(
  ctx: CommandContext,
  io: CloudCliIo,
  slug: string,
  deps: CloudOpsDeps,
): Promise<void> {
  const host = requireHost(ctx, "rm");
  const client = new DenextCloudClient(await resolveClientOpts(deps));
  await client.removeDomain(slug, host);
  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, removed: host }));
    return;
  }
  io.log(`  Removed ${host} from ${slug}.`);
}

/** Run `denext domains ls | add <host> | verify <host> | rm <host> [--app <slug>]`. */
export async function runDomains(ctx: CommandContext, deps: CloudOpsDeps = {}): Promise<void> {
  const io = deps.io ?? consoleIo;
  const action = ctx.positionals[0] ?? "ls";
  const slug = resolveCloudAppSlug(ctx);
  if (action === "ls") return await domainsLs(ctx, io, slug, deps);
  if (action === "add") return await domainsAdd(ctx, io, slug, deps);
  if (action === "verify") return await domainsVerify(ctx, io, slug, deps);
  if (action === "rm") return await domainsRm(ctx, io, slug, deps);
  throw new Error(`unknown action "${action}" (expected: ls, add, verify, rm)`);
}

// -----------------------------------------------------------------------------
// Managed DB snapshot / restore actions for `denext db`
// -----------------------------------------------------------------------------

async function openDbCloud(
  ctx: CommandContext,
  projectDir: string,
  deps: CloudOpsDeps,
): Promise<{ readonly io: CloudCliIo; readonly slug: string; readonly client: DenextCloudClient }> {
  return {
    io: deps.io ?? consoleIo,
    slug: resolveCloudAppSlug(ctx, projectDir),
    client: new DenextCloudClient(await resolveClientOpts(deps)),
  };
}

/** Run `denext db backup [--label <name>] [--app <slug>]`. */
export async function runCloudDbBackup(
  ctx: CommandContext,
  projectDir: string,
  deps: CloudOpsDeps = {},
): Promise<void> {
  const { io, slug, client } = await openDbCloud(ctx, projectDir, deps);
  const snapshot = await client.createDbSnapshot(slug, stringFlag(ctx, "label"));
  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, snapshot }));
    return;
  }
  const tag = snapshot.label ? ` (${snapshot.label})` : "";
  io.log(`  Created DB snapshot ${snapshot.id}${tag} for ${slug} (${snapshot.sizeBytes} bytes)`);
}

/** Run `denext db snapshots [--app <slug>]`. */
export async function runCloudDbSnapshots(
  ctx: CommandContext,
  projectDir: string,
  deps: CloudOpsDeps = {},
): Promise<void> {
  const { io, slug, client } = await openDbCloud(ctx, projectDir, deps);
  const snapshots = await client.listDbSnapshots(slug);
  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, snapshots }));
    return;
  }
  if (snapshots.length === 0) {
    io.log(`No DB snapshots found for ${slug}.`);
    return;
  }
  for (const s of snapshots) {
    const label = s.label ? ` [${s.label}]` : "";
    io.log(`  ${s.id}  ${s.createdAt}  ${s.sizeBytes}B${label}`);
  }
}

/** Run `denext db restore [--snapshot <id> | --timestamp <iso>] [--app <slug>]`. */
export async function runCloudDbRestore(
  ctx: CommandContext,
  projectDir: string,
  deps: CloudOpsDeps = {},
): Promise<void> {
  const snapshotId = stringFlag(ctx, "snapshot");
  const timestamp = stringFlag(ctx, "timestamp");
  if (!snapshotId && !timestamp) throw new Error("pass --snapshot <id> or --timestamp <iso-8601>");
  if (snapshotId && timestamp) throw new Error("pass --snapshot or --timestamp, not both");
  const { io, slug, client } = await openDbCloud(ctx, projectDir, deps);
  const result = await client.restoreDb(slug, {
    ...(snapshotId ? { snapshotId } : {}),
    ...(timestamp ? { timestamp } : {}),
  });
  if (ctx.global.json) {
    io.log(JSON.stringify(result));
    return;
  }
  const target = result.timestamp ?? result.snapshotId ?? result.r2Key ?? "";
  io.log(`  Restored ${slug} database (${result.mode}: ${target}).`);
}

// -----------------------------------------------------------------------------
// `denext build --cloud --target ios|android|macos|windows|linux [--app <slug>]`
// -----------------------------------------------------------------------------

function parseCloudBuildTarget(raw: string | undefined): CloudBuildTarget {
  if (raw && (CLOUD_BUILD_TARGETS as readonly string[]).includes(raw)) {
    return raw as CloudBuildTarget;
  }
  throw new Error(`--cloud requires --target <${CLOUD_BUILD_TARGETS.join("|")}>`);
}

/** Run `denext build --cloud --target <platform> [--app <slug>]`. */
export async function runCloudBuild(
  ctx: CommandContext,
  dir: string,
  deps: CloudOpsDeps = {},
): Promise<void> {
  const io = deps.io ?? consoleIo;
  const target = parseCloudBuildTarget(stringFlag(ctx, "target"));
  const slug = resolveCloudAppSlug(ctx, dir);
  const client = new DenextCloudClient(await resolveClientOpts(deps));

  await client.ensureProject({ slug, name: slug, runtimeVersion: VERSION });
  const packed = await packSourceTarGz(dir);
  if (!ctx.global.json) {
    io.log(
      `  Packed ${packed.files.length} source file(s) (${
        (packed.bytes.byteLength / 1024).toFixed(1)
      } KiB) for ${slug} [${target}]`,
    );
  }

  const build = await client.createBuild(slug, { target, bundleSha256: packed.sha256 });
  const logLines: string[] = [];
  const streamed = await client.streamBuildLogs(build.id, (line) => {
    logLines.push(line);
    if (!ctx.global.json) io.log(`  ${line}`);
  });

  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, build, status: streamed.status, logs: logLines }));
  } else {
    io.log(`  Cloud build ${build.id}: ${streamed.status}`);
    if (build.artifactUrl) io.log(`  Artifact: ${build.artifactUrl}`);
  }
  if (build.status === "failed" || streamed.status === "failed") {
    const reason = build.errorMessage ? `: ${build.errorMessage}` : "";
    throw new Error(`cloud build ${build.id} failed${reason}`);
  }
}

// -----------------------------------------------------------------------------
// `denext ota publish --cloud [dir] [--channel <name>] [--app <slug>]`
// -----------------------------------------------------------------------------

/** Run `denext ota publish --cloud [dir] [--channel <name>] [--app <slug>]`. */
export async function runCloudOtaPublish(
  ctx: CommandContext,
  deps: CloudOpsDeps = {},
): Promise<void> {
  const io = deps.io ?? consoleIo;
  if (ctx.flags.cloud !== true) {
    throw new Error("pass --cloud to publish an OTA manifest to Denext Cloud");
  }
  const cwd = resolve(ctx.global.cwd ?? ".");
  const exportDir = resolve(cwd, ctx.positionals[1] ?? "out");
  const manifestPath = join(exportDir, "_denext", "ota.json");
  let rawBytes: Uint8Array;
  try {
    rawBytes = await Deno.readFile(manifestPath);
  } catch {
    throw new Error(
      `OTA manifest not found at ${manifestPath} — run \`denext ota manifest ${
        ctx.positionals[1] ?? "out"
      }\` first`,
    );
  }
  const parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as {
    version?: string;
    signature?: string;
  };
  const version = stringFlag(ctx, "version") ?? parsed.version;
  if (!version) throw new Error(`OTA manifest ${manifestPath} has no version field`);

  const manifestSha256 = await sha256HexBytes(rawBytes);
  const channel = stringFlag(ctx, "channel") ?? "production";
  const slug = resolveCloudAppSlug(ctx, cwd);
  const client = new DenextCloudClient(await resolveClientOpts(deps));

  await client.ensureProject({ slug, name: slug, runtimeVersion: VERSION });
  const release = await client.publishOta(slug, {
    channel,
    version,
    runtimeVersion: VERSION,
    manifestSha256,
    ...(typeof parsed.signature === "string" ? { signature: parsed.signature } : {}),
  });

  if (ctx.global.json) {
    io.log(JSON.stringify({ app: slug, release }));
    return;
  }
  io.log(
    `  Published OTA release ${release.id} to ${slug} (${release.channel} v${release.version})`,
  );
  io.log(`  Manifest SHA-256: ${release.manifestSha256}`);
}

export const envCommand: CommandSpec = {
  ...commandMeta("env"),
  run: (ctx) => execCloudVerb("env", () => runEnv(ctx)),
};

export const logsCommand: CommandSpec = {
  ...commandMeta("logs"),
  run: (ctx) => execCloudVerb("logs", () => runLogs(ctx)),
};

export const domainsCommand: CommandSpec = {
  ...commandMeta("domains"),
  run: (ctx) => execCloudVerb("domains", () => runDomains(ctx)),
};
