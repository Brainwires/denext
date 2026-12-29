// Comprehensive tests for Denext Cloud Phase 1 + Phase 4 CLI:
// - Credentials store (`0600` mode, XDG / DENEXT_CLOUD_CREDENTIALS / DENEXT_CLOUD_TOKEN overrides)
// - Pure-TS POSIX ustar `.tar.gz` packer (header checksums + gzip roundtrip + exclude rules)
// - Typed DenextCloudClient + SSE log streaming
// - First-party `denext-cloud` deploy preset (`prepare` + `deploy` + default fallback when logged in)
// - All CLI verbs (`login`, `logout`, `whoami`, `deploy`, `deploy --preview`, `env`, `logs`,
//   `domains`, `db backup/snapshots/restore`, `build --cloud`, `ota publish --cloud`) against
//   a local `Deno.serve` mock Denext Cloud control plane.

import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { fromFileUrl, join } from "@std/path";
import { collectDeployManifest } from "../src/build/deploy-manifest.ts";
import { resolveDeployAdapter } from "../src/build/deploy-run.ts";
import type { ProjectPaths } from "../src/build/paths.ts";
import type { CommandContext } from "../src/cli/command.ts";
import {
  browserCommand,
  loginCommand,
  logoutCommand,
  runLogin,
  runLogout,
  runWhoami,
  whoamiCommand,
} from "../src/cli/commands/cloud-auth.ts";
import {
  domainsCommand,
  envCommand,
  logsCommand,
  runCloudBuild,
  runCloudDbBackup,
  runCloudDbRestore,
  runCloudDbSnapshots,
  runCloudOtaPublish,
  runDomains,
  runEnv,
  runLogs,
} from "../src/cli/commands/cloud-ops.ts";
import { DB_ACTIONS } from "../src/cli/commands/db.ts";
import {
  clearCloudCredentials,
  cloudCredentialsPath,
  createUstarTar,
  DENEXT_CLOUD_DEFAULT_API_URL,
  DenextCloudClient,
  DenextCloudError,
  gzipCompress,
  isLoggedInToCloud,
  normalizeApiUrl,
  packDeployTarGz,
  packSourceTarGz,
  readCloudCredentials,
  resolveCloudAuth,
  type UserSummary,
  writeCloudCredentials,
} from "../src/deploy/cloud-client.ts";
import { denextCloud } from "../src/deploy/mod.ts";
import type { DeployContext, DeployWriteOptions } from "../src/deploy/adapter.ts";
import { fixtureProject } from "./helpers/deploy-fixture.ts";
import { boundedOutput } from "./helpers/bounded-command.ts";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

const MOCK_USER: UserSummary = {
  id: "usr_1",
  email: "dev@example.com",
  emailVerified: true,
  orgId: "org_1",
  orgName: "Acme Corp",
  plan: "pro",
  limits: {
    tier: "pro",
    priceUsdMonthly: 29,
    maxApps: 5,
    alwaysOn: true,
    idleSleepSeconds: null,
    customDomains: true,
    previews: true,
    regionSelect: false,
    dbStorageMb: 5120,
    litestreamR2: true,
    pitrBackups: false,
    cloudBuildsPerMonth: 15,
    otaEnabled: true,
    ramLimitMb: 1024,
    cpuLimit: 1,
    pidsLimit: 256,
  },
  createdAt: "2026-01-01T00:00:00.000Z",
};

interface MockServerState {
  devicePollMode: "approve" | "deny" | "expire" | "no_token";
  devicePollCount: number;
  deployFailNext: boolean;
  buildFailNext: boolean;
  logsJsonMode: boolean;
  projects: Map<string, Record<string, unknown>>;
  deployments: Map<string, Array<Record<string, unknown>>>;
  deploymentLogs: Map<string, { status: string; lines: string[] }>;
  envVars: Map<string, Map<string, string>>;
  domains: Map<string, Map<string, Record<string, unknown>>>;
  snapshots: Map<string, Array<Record<string, unknown>>>;
  builds: Map<string, Record<string, unknown>>;
  otaReleases: Array<Record<string, unknown>>;
  lastDeployMeta: Record<string, unknown> | null;
  lastDeployBytes: Uint8Array | null;
}

function mockJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockErr(status: number, code: string, message: string): Response {
  return mockJson({ error: { code, message } }, status);
}

function mockSse(lines: string[], status: string): Response {
  const chunks = lines.map((line) => `event: log\ndata: ${JSON.stringify({ line })}\n\n`);
  chunks.push(`event: done\ndata: ${JSON.stringify({ status })}\n\n`);
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream; charset=utf-8" },
  });
}

interface MockCtx {
  readonly state: MockServerState;
  readonly validToken: string;
  nextId(prefix: string): string;
}

const POLL_RESPONSES: Record<MockServerState["devicePollMode"], (t: string) => unknown> = {
  deny: () => ({ status: "denied" }),
  expire: () => ({ status: "expired" }),
  no_token: () => ({ status: "approved" }),
  approve: (token) => ({ status: "approved", token, tokenName: "denext CLI", user: MOCK_USER }),
};

function routeMockAuth(
  ctx: MockCtx,
  method: string,
  path: string,
  origin: string,
): Response | null {
  if (method !== "POST") return null;
  if (path === "/v1/auth/device/start") {
    ctx.state.devicePollCount = 0;
    return mockJson({
      deviceCode: "dev_code_1",
      userCode: "ABCD-1234",
      verificationUri: `${origin}/device`,
      verificationUriComplete: `${origin}/device?code=ABCD-1234`,
      expiresIn: 60,
      interval: 0.01,
    });
  }
  if (path === "/v1/auth/device/poll") {
    ctx.state.devicePollCount += 1;
    const body = ctx.state.devicePollCount === 1
      ? { status: "pending" }
      : POLL_RESPONSES[ctx.state.devicePollMode](ctx.validToken);
    return mockJson(body);
  }
  return path === "/v1/auth/logout" ? mockJson({ ok: true }) : null;
}

async function createMockProject(ctx: MockCtx, req: Request): Promise<Response> {
  const body = await req.json() as {
    slug: string;
    name?: string;
    region?: string;
    runtimeVersion?: string;
  };
  const proj = {
    id: ctx.nextId("prj"),
    orgId: MOCK_USER.orgId,
    slug: body.slug,
    name: body.name ?? body.slug,
    region: body.region ?? "us-east",
    runtimeVersion: body.runtimeVersion ?? "5.3.1",
    defaultUrl: `https://${body.slug}.denext.app`,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  ctx.state.projects.set(body.slug, proj);
  return mockJson({ project: proj }, 201);
}

async function routeMockProjects(
  ctx: MockCtx,
  req: Request,
  method: string,
  path: string,
): Promise<Response | null> {
  if (path === "/v1/whoami") return method === "GET" ? mockJson({ user: MOCK_USER }) : null;
  if (path === "/v1/projects") {
    if (method === "GET") return mockJson({ projects: [...ctx.state.projects.values()] });
    return method === "POST" ? await createMockProject(ctx, req) : null;
  }
  const m = method === "GET" ? /^\/v1\/projects\/([^/]+)$/.exec(path) : null;
  if (!m) return null;
  const slug = decodeURIComponent(m[1]);
  const proj = ctx.state.projects.get(slug);
  return proj
    ? mockJson({ project: proj })
    : mockErr(404, "project_not_found", `Project "${slug}" not found`);
}

function mockDeployHostname(slug: string, kind: string, branch: string | null): string {
  if (kind !== "preview") return `${slug}.denext.app`;
  const suffix = (branch ?? "preview").replace(/[^a-z0-9-]+/gi, "-");
  return `${slug}-${suffix}.denext.app`;
}

function buildMockDeployment(
  ctx: MockCtx,
  slug: string,
  meta: Record<string, unknown>,
  byteLength: number,
) {
  const kind = meta.kind === "preview" ? "preview" : "production";
  const branch = typeof meta.branch === "string" ? meta.branch : null;
  const hostname = mockDeployHostname(slug, kind, branch);
  const failed = ctx.state.deployFailNext;
  ctx.state.deployFailNext = false;
  const id = ctx.nextId("dep");
  const statusFields = failed
    ? { status: "failed", containerId: null, errorMessage: "health check timed out", liveAt: null }
    : {
      status: "live",
      containerId: `ctr_${id}`,
      errorMessage: null,
      liveAt: "2026-01-01T00:00:02.000Z",
    };
  const dep = {
    id,
    projectId: (ctx.state.projects.get(slug)?.id as string) ?? "prj_1",
    projectSlug: slug,
    kind,
    branch,
    hostname,
    url: `https://${hostname}`,
    runtimeVersion: String(meta.runtimeVersion ?? "5.3.1"),
    bundleSha256: "a".repeat(64),
    bundleBytes: byteLength,
    runnerNodeId: "runner-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...statusFields,
  };
  const lines = failed
    ? ["[runner] starting container", "[runner] health check failed"]
    : ["[runner] unpacked bundle", `[runner] live at https://${hostname}`];
  return { dep, lines };
}

async function createMockDeployment(
  ctx: MockCtx,
  req: Request,
  slug: string,
): Promise<Response> {
  const metaHeader = req.headers.get("x-denext-deploy-meta") ?? "";
  const meta = metaHeader
    ? JSON.parse(TEXT_DECODER.decode(decodeBase64(metaHeader))) as Record<string, unknown>
    : {};
  const bytes = new Uint8Array(await req.arrayBuffer());
  ctx.state.lastDeployMeta = meta;
  ctx.state.lastDeployBytes = bytes;
  const { dep, lines } = buildMockDeployment(ctx, slug, meta, bytes.byteLength);
  const list = ctx.state.deployments.get(slug) ?? [];
  list.unshift(dep);
  ctx.state.deployments.set(slug, list);
  ctx.state.deploymentLogs.set(dep.id, { status: dep.status, lines });
  return mockJson({ deployment: dep }, 201);
}

async function routeMockDeployments(
  ctx: MockCtx,
  req: Request,
  method: string,
  path: string,
): Promise<Response | null> {
  const depMatch = /^\/v1\/projects\/([^/]+)\/deployments$/.exec(path);
  if (depMatch) {
    const slug = decodeURIComponent(depMatch[1]);
    if (method === "GET") return mockJson({ deployments: ctx.state.deployments.get(slug) ?? [] });
    if (method === "POST") return await createMockDeployment(ctx, req, slug);
  }
  const logMatch = /^\/v1\/deployments\/([^/]+)\/logs$/.exec(path);
  if (!logMatch || method !== "GET") return null;
  const id = decodeURIComponent(logMatch[1]);
  const entry = ctx.state.deploymentLogs.get(id);
  if (!entry) return mockErr(404, "deployment_not_found", "Deployment not found");
  return ctx.state.logsJsonMode
    ? mockJson({ deploymentId: id, status: entry.status, logs: entry.lines.join("\n") })
    : mockSse(entry.lines, entry.status);
}

async function routeMockEnv(
  ctx: MockCtx,
  req: Request,
  method: string,
  path: string,
): Promise<Response | null> {
  const listMatch = /^\/v1\/projects\/([^/]+)\/env$/.exec(path);
  if (listMatch && method === "GET") {
    const map = ctx.state.envVars.get(decodeURIComponent(listMatch[1])) ??
      new Map<string, string>();
    return mockJson({
      env: [...map.keys()].sort().map((key) => ({ key, updatedAt: "2026-01-01T00:00:00.000Z" })),
    });
  }
  const keyMatch = /^\/v1\/projects\/([^/]+)\/env\/([^/]+)$/.exec(path);
  if (!keyMatch) return null;
  const slug = decodeURIComponent(keyMatch[1]);
  const key = decodeURIComponent(keyMatch[2]);
  const map = ctx.state.envVars.get(slug) ?? new Map<string, string>();
  ctx.state.envVars.set(slug, map);
  if (method === "PUT") {
    const body = await req.json() as { value: string };
    map.set(key, body.value);
    return mockJson({ key, updatedAt: "2026-01-01T00:00:00.000Z" });
  }
  if (method === "DELETE") {
    return map.delete(key)
      ? mockJson({ ok: true })
      : mockErr(404, "env_var_not_found", `Key "${key}" not found`);
  }
  return null;
}

async function addMockDomain(ctx: MockCtx, req: Request, slug: string): Promise<Response> {
  const map = ctx.state.domains.get(slug) ?? new Map<string, Record<string, unknown>>();
  ctx.state.domains.set(slug, map);
  const body = await req.json() as { hostname: string };
  const rec = {
    id: ctx.nextId("dom"),
    projectId: "prj_1",
    hostname: body.hostname,
    verificationToken: "denext-verify-abc123",
    txtRecordName: `_denext.${body.hostname}`,
    verified: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    verifiedAt: null,
  };
  map.set(body.hostname, rec);
  return mockJson({ domain: rec }, 201);
}

function verifyMockDomain(ctx: MockCtx, slug: string, host: string): Response {
  const rec = ctx.state.domains.get(slug)?.get(host);
  if (!rec) return mockErr(404, "domain_not_found", `Domain "${host}" not found`);
  const verified = { ...rec, verified: true, verifiedAt: "2026-01-01T00:01:00.000Z" };
  ctx.state.domains.get(slug)!.set(host, verified);
  return mockJson({ domain: verified, verified: true });
}

function deleteMockDomain(ctx: MockCtx, slug: string, host: string): Response {
  return ctx.state.domains.get(slug)?.delete(host)
    ? mockJson({ ok: true })
    : mockErr(404, "domain_not_found", `Domain "${host}" not found`);
}

async function routeMockDomainsList(
  ctx: MockCtx,
  req: Request,
  method: string,
  slug: string,
): Promise<Response | null> {
  if (method === "GET") {
    const items = ctx.state.domains.get(slug);
    return mockJson({ domains: items ? [...items.values()] : [] });
  }
  return method === "POST" ? await addMockDomain(ctx, req, slug) : null;
}

async function routeMockDomains(
  ctx: MockCtx,
  req: Request,
  method: string,
  path: string,
): Promise<Response | null> {
  const listMatch = /^\/v1\/projects\/([^/]+)\/domains$/.exec(path);
  if (listMatch) {
    return await routeMockDomainsList(ctx, req, method, decodeURIComponent(listMatch[1]));
  }
  const hostMatch = /^\/v1\/projects\/([^/]+)\/domains\/([^/]+)(\/verify)?$/.exec(path);
  if (!hostMatch) return null;
  const slug = decodeURIComponent(hostMatch[1]);
  const host = decodeURIComponent(hostMatch[2]);
  if (hostMatch[3]) return method === "POST" ? verifyMockDomain(ctx, slug, host) : null;
  return method === "DELETE" ? deleteMockDomain(ctx, slug, host) : null;
}

async function restoreMockDb(req: Request, slug: string): Promise<Response> {
  const body = await req.json() as { snapshotId?: string; timestamp?: string };
  return mockJson({
    ok: true,
    mode: body.timestamp ? "pitr" : "snapshot",
    projectId: "prj_1",
    slug,
    ...(body.snapshotId ? { snapshotId: body.snapshotId } : {}),
    ...(body.timestamp ? { timestamp: body.timestamp } : {}),
  });
}

async function createMockSnapshot(ctx: MockCtx, req: Request, slug: string): Promise<Response> {
  const body = await req.json() as { label?: string };
  const snap = {
    id: ctx.nextId("snap"),
    projectId: "prj_1",
    label: body.label ?? null,
    r2Key: "snapshots/org_1/prj_1/snap.sqlite",
    sizeBytes: 4096,
    sha256: "b".repeat(64),
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const list = ctx.state.snapshots.get(slug) ?? [];
  list.unshift(snap);
  ctx.state.snapshots.set(slug, list);
  return mockJson({ snapshot: snap }, 201);
}

async function routeMockDb(
  ctx: MockCtx,
  req: Request,
  method: string,
  path: string,
): Promise<Response | null> {
  const m = /^\/v1\/apps\/([^/]+)\/db\/(snapshot|snapshots|restore)$/.exec(path);
  if (!m) return null;
  const slug = decodeURIComponent(m[1]);
  if (m[2] === "snapshot" && method === "POST") return await createMockSnapshot(ctx, req, slug);
  if (m[2] === "snapshots" && method === "GET") {
    return mockJson({ snapshots: ctx.state.snapshots.get(slug) ?? [] });
  }
  return m[2] === "restore" && method === "POST" ? await restoreMockDb(req, slug) : null;
}

async function createMockBuild(ctx: MockCtx, req: Request, slug: string): Promise<Response> {
  const body = await req.json() as { target: string; bundleSha256?: string };
  const failed = ctx.state.buildFailNext;
  ctx.state.buildFailNext = false;
  const id = ctx.nextId("bld");
  const build = {
    id,
    projectId: "prj_1",
    target: body.target,
    status: failed ? "failed" : "succeeded",
    bundleSha256: body.bundleSha256 ?? "c".repeat(64),
    artifactUrl: failed ? null : `https://cloud.denext.dev/artifacts/${slug}/${id}.ipa`,
    durationSecs: 42,
    errorMessage: failed ? "xcodebuild exit 65" : null,
    createdAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:42.000Z",
  };
  ctx.state.builds.set(id, build);
  return mockJson({ build }, 201);
}

async function publishMockOta(ctx: MockCtx, req: Request, slug: string): Promise<Response> {
  const body = await req.json() as {
    channel?: string;
    version: string;
    runtimeVersion?: string;
    manifestSha256: string;
    signature?: string;
  };
  const channel = body.channel ?? "production";
  const release = {
    id: ctx.nextId("ota"),
    projectId: "prj_1",
    channel,
    version: body.version,
    runtimeVersion: body.runtimeVersion ?? "5.3.1",
    manifestSha256: body.manifestSha256,
    r2Prefix: `ota/${slug}/${channel}/${body.version}`,
    signature: body.signature ?? "sig_server_hmac",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  ctx.state.otaReleases.push(release);
  return mockJson({ release }, 201);
}

async function routeMockBuildsAndOta(
  ctx: MockCtx,
  req: Request,
  method: string,
  path: string,
): Promise<Response | null> {
  const bldMatch = /^\/v1\/projects\/([^/]+)\/builds$/.exec(path);
  if (bldMatch && method === "POST") {
    return await createMockBuild(ctx, req, decodeURIComponent(bldMatch[1]));
  }
  const logMatch = /^\/v1\/builds\/([^/]+)\/logs$/.exec(path);
  if (logMatch && method === "GET") {
    const build = ctx.state.builds.get(decodeURIComponent(logMatch[1]));
    if (!build) return mockErr(404, "build_not_found", "Cloud build not found");
    return mockSse(
      [`[Denext Cloud] building ${build.target}`, `[Denext Cloud] status=${build.status}`],
      String(build.status),
    );
  }
  const otaMatch = /^\/v1\/projects\/([^/]+)\/ota\/publish$/.exec(path);
  if (otaMatch && method === "POST") {
    return await publishMockOta(ctx, req, decodeURIComponent(otaMatch[1]));
  }
  return null;
}

function startMockCloudServer(validToken = "dnx_live_testtoken123"): {
  url: string;
  state: MockServerState;
  close: () => Promise<void>;
} {
  const state: MockServerState = {
    devicePollMode: "approve",
    devicePollCount: 0,
    deployFailNext: false,
    buildFailNext: false,
    logsJsonMode: false,
    projects: new Map(),
    deployments: new Map(),
    deploymentLogs: new Map(),
    envVars: new Map(),
    domains: new Map(),
    snapshots: new Map(),
    builds: new Map(),
    otaReleases: [],
    lastDeployMeta: null,
    lastDeployBytes: null,
  };
  let seq = 1;
  const ctx: MockCtx = { state, validToken, nextId: (prefix) => `${prefix}_${seq++}` };

  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, async (req) => {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method.toUpperCase();

    const authRes = routeMockAuth(ctx, method, path, url.origin);
    if (authRes) return authRes;
    if (req.headers.get("authorization") !== `Bearer ${validToken}`) {
      return mockErr(401, "unauthorized", "Invalid API token");
    }
    return (await routeMockProjects(ctx, req, method, path)) ??
      (await routeMockDeployments(ctx, req, method, path)) ??
      (await routeMockEnv(ctx, req, method, path)) ??
      (await routeMockDomains(ctx, req, method, path)) ??
      (await routeMockDb(ctx, req, method, path)) ??
      (await routeMockBuildsAndOta(ctx, req, method, path)) ??
      mockErr(404, "not_found", `No mock route for ${method} ${path}`);
  });

  const addr = server.addr as Deno.NetAddr;
  return { url: `http://127.0.0.1:${addr.port}`, state, close: () => server.shutdown() };
}

/** Parse a POSIX ustar tar archive into file entries and verify every header checksum. */
function parseAndVerifyUstar(tar: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  let offset = 0;
  while (offset + 512 <= tar.byteLength) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const magic = TEXT_DECODER.decode(header.subarray(257, 263));
    assertEquals(magic, "ustar\0", "ustar magic");
    assertEquals(TEXT_DECODER.decode(header.subarray(263, 265)), "00", "ustar version");

    const storedChecksum = parseInt(
      TEXT_DECODER.decode(header.subarray(148, 156)).replace(/\0.*$/, "").trim(),
      8,
    );
    let computed = 0;
    for (let i = 0; i < 512; i++) {
      computed += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    assertEquals(computed, storedChecksum, "ustar header checksum");

    const name = TEXT_DECODER.decode(header.subarray(0, 100)).replace(/\0.*$/, "");
    const prefix = TEXT_DECODER.decode(header.subarray(345, 500)).replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${name}` : name;
    const size = parseInt(
      TEXT_DECODER.decode(header.subarray(124, 136)).replace(/\0.*$/, "").trim(),
      8,
    );
    offset += 512;
    out.set(fullName, tar.slice(offset, offset + size));
    offset += Math.ceil(size / 512) * 512;
  }
  return out;
}

async function gunzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function makeCtx(
  positionals: string[],
  flags: Record<string, string | number | boolean> = {},
  global: Partial<CommandContext["global"]> = {},
): CommandContext {
  return {
    positionals,
    flags,
    global: { json: false, verbose: false, quiet: false, ...global },
    rest: [],
  };
}

function captureIo() {
  const lines: string[] = [];
  return {
    lines,
    io: {
      log: (l: string) => lines.push(l),
      error: (l: string) => lines.push(`ERR: ${l}`),
    },
  };
}

// -----------------------------------------------------------------------------
// 1. Credentials store tests
// -----------------------------------------------------------------------------

Deno.test("denext-cloud credentials: path resolution, 0600 write, read, clear and env overrides", async () => {
  const tmp = await Deno.makeTempDir({ prefix: "dnx-cloud-creds-" });
  try {
    assertEquals(
      cloudCredentialsPath((k) =>
        k === "DENEXT_CLOUD_CREDENTIALS" ? "/custom/creds.json" : undefined
      ),
      "/custom/creds.json",
    );
    assertEquals(
      cloudCredentialsPath((k) => k === "XDG_CONFIG_HOME" ? "/xdg" : undefined),
      join("/xdg", "denext", "credentials.json"),
    );
    assertEquals(
      cloudCredentialsPath((k) => k === "HOME" ? "/home/alice" : undefined),
      join("/home/alice", ".config", "denext", "credentials.json"),
    );
    assertEquals(
      cloudCredentialsPath(() => undefined),
      join(".config", "denext", "credentials.json"),
    );

    const credFile = join(tmp, "nested", "credentials.json");
    const env = (k: string) => k === "DENEXT_CLOUD_CREDENTIALS" ? credFile : undefined;

    assertEquals(await readCloudCredentials(env), null);
    assertEquals(isLoggedInToCloud(env), false);
    assertEquals(await clearCloudCredentials(env), false);

    const writtenPath = await writeCloudCredentials({
      token: "dnx_live_abc",
      apiUrl: "https://cloud.denext.dev/",
      email: "dev@example.com",
      orgName: "Acme",
    }, env);
    assertEquals(writtenPath, credFile);

    if (Deno.build.os !== "windows") {
      const mode = (await Deno.stat(credFile)).mode! & 0o777;
      assertEquals(mode, 0o600, "credentials.json must be owner-only (0600)");
    }

    const read = await readCloudCredentials(env);
    assertEquals(read?.token, "dnx_live_abc");
    assertEquals(read?.apiUrl, DENEXT_CLOUD_DEFAULT_API_URL);
    assertEquals(read?.email, "dev@example.com");
    assertEquals(isLoggedInToCloud(env), true);

    const resolved = await resolveCloudAuth({
      env: (k) => {
        if (k === "DENEXT_CLOUD_CREDENTIALS") return credFile;
        if (k === "DENEXT_CLOUD_TOKEN") return "dnx_live_env_override";
        if (k === "DENEXT_CLOUD_URL") return "http://127.0.0.1:9999/";
        return undefined;
      },
    });
    assertEquals(resolved, {
      apiUrl: "http://127.0.0.1:9999",
      token: "dnx_live_env_override",
    });
    assertEquals(
      isLoggedInToCloud((k) => k === "DENEXT_CLOUD_TOKEN" ? "dnx_live_x" : undefined),
      true,
    );

    // Malformed credentials file & empty-token JSON both return null safely
    assertEquals(normalizeApiUrl(""), DENEXT_CLOUD_DEFAULT_API_URL);
    await Deno.writeTextFile(credFile, "{not-json");
    assertEquals(await readCloudCredentials(env), null);
    assertEquals(isLoggedInToCloud(env), false);
    await Deno.writeTextFile(credFile, JSON.stringify({ token: "   " }));
    assertEquals(await readCloudCredentials(env), null);
    await Deno.writeTextFile(credFile, JSON.stringify({ token: "dnx_live_bare" }));
    const bareRead = await readCloudCredentials(env);
    assertEquals(bareRead?.updatedAt, "");

    assertEquals(await clearCloudCredentials(env), true);
    assertEquals(await clearCloudCredentials(env), false);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

// -----------------------------------------------------------------------------
// 2. Pure-TS POSIX ustar .tar.gz packer tests
// -----------------------------------------------------------------------------

Deno.test("denext-cloud packer: POSIX ustar headers, checksums, gzip roundtrip and excludes", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dnx-cloud-pack-" });
  try {
    const longSubdir = `public/${"a".repeat(60)}/${"b".repeat(50)}`;
    await Deno.mkdir(join(dir, ".denext", "deploy", "fly"), { recursive: true });
    await Deno.mkdir(join(dir, ".denext", "client"), { recursive: true });
    await Deno.mkdir(join(dir, longSubdir), { recursive: true });
    await Deno.mkdir(join(dir, ".git"), { recursive: true });
    await Deno.mkdir(join(dir, "app"), { recursive: true });

    await Deno.writeTextFile(join(dir, "deno.json"), '{"name":"demo"}\n');
    await Deno.writeTextFile(join(dir, "denext.config.ts"), "export default {};\n");
    await Deno.writeTextFile(join(dir, "package.json"), '{"name":"demo"}\n');
    await Deno.writeTextFile(join(dir, ".denext", "deploy-manifest.json"), '{"version":1}\n');
    await Deno.writeTextFile(join(dir, ".denext", ".denext-lock"), "");
    await Deno.writeTextFile(join(dir, ".denext", ".denext-lock-out"), "");
    await Deno.writeTextFile(join(dir, ".denext", "client", "app.js"), "console.log(1);\n");
    await Deno.writeTextFile(join(dir, ".denext", "deploy", "fly", "fly.toml"), "secret\n");
    await Deno.writeTextFile(join(dir, longSubdir, "hello.txt"), "long-path-ok");
    await Deno.writeTextFile(join(dir, "app", "page.tsx"), "export default () => <p>hi</p>;\n");
    await Deno.writeTextFile(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");

    const packed = await packDeployTarGz(dir);
    assertEquals(packed.bytes[0], 0x1f);
    assertEquals(packed.bytes[1], 0x8b);
    assertEquals(packed.sha256.length, 64);
    assert(packed.files.includes("deno.json"));
    assert(packed.files.includes("denext.config.ts"));
    assert(packed.files.includes("package.json"));
    assert(packed.files.includes("deploy-manifest.json"));
    assert(packed.files.includes(".denext/deploy-manifest.json"));
    assert(packed.files.includes(".denext/client/app.js"));
    assert(packed.files.includes(`${longSubdir}/hello.txt`));
    assert(
      !packed.files.some((f) => f.startsWith(".denext/deploy/")),
      "must exclude .denext/deploy",
    );
    assert(
      !packed.files.some((f) => f.startsWith(".denext/.denext-lock")),
      "must exclude .denext/.denext-lock* advisory lock files",
    );

    const extracted = parseAndVerifyUstar(await gunzip(packed.bytes));
    assertEquals(TEXT_DECODER.decode(extracted.get("deno.json")!), '{"name":"demo"}\n');
    assertEquals(TEXT_DECODER.decode(extracted.get("deploy-manifest.json")!), '{"version":1}\n');
    assertEquals(TEXT_DECODER.decode(extracted.get(`${longSubdir}/hello.txt`)!), "long-path-ok");

    // Source packer excludes .git and .denext, includes app/page.tsx
    const source = await packSourceTarGz(dir);
    assert(source.files.includes("app/page.tsx"));
    assert(!source.files.some((f) => f.startsWith(".git/") || f.startsWith(".denext/")));

    // Path exceeding ustar prefix+name limits throws
    assertThrows(
      () => createUstarTar([{ path: "x".repeat(260), data: TEXT_ENCODER.encode("hi") }]),
      Error,
      "POSIX ustar limit",
    );

    // Direct gzipCompress roundtrip
    const gz = await gzipCompress(TEXT_ENCODER.encode("denext-cloud"));
    assertEquals(TEXT_DECODER.decode(await gunzip(gz)), "denext-cloud");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// -----------------------------------------------------------------------------
// 3. Preset prepare, deploy, and default adapter fallback
// -----------------------------------------------------------------------------

Deno.test("denext-cloud preset: prepare, deploy (prod & preview), dry-run, errors, and default fallback", async () => {
  const mock = startMockCloudServer();
  const paths = await fixtureProject();
  try {
    const manifest = await collectDeployManifest(paths);
    await Deno.writeTextFile(
      join(paths.outDir, "deploy-manifest.json"),
      JSON.stringify(manifest, null, 2),
    );

    const written = new Map<string, string>();
    const logs: string[] = [];
    const warnings: string[] = [];
    const makeDeployCtx = (
      over: Partial<DeployContext> & { vars?: Record<string, string> } = {},
    ): DeployContext => ({
      manifest,
      projectDir: paths.projectDir,
      outDir: join(paths.outDir, "deploy", "denext-cloud"),
      dryRun: false,
      writeFile: (p: string, c: string, _o?: DeployWriteOptions) => {
        written.set(p, c);
        return Promise.resolve(true);
      },
      log: (m) => logs.push(m),
      warn: (m) => warnings.push(m),
      env: (name) => over.vars?.[name],
      which: () => Promise.resolve(null),
      run: () => Promise.resolve(0),
      exportStatic: () => Promise.resolve(join(paths.projectDir, "out")),
      ...over,
    });

    // prepare writes cloud-manifest.json and warns on start.tls
    const adapter = denextCloud({ app: "shop-app", region: "us-east", apiUrl: mock.url });
    await adapter.prepare(
      makeDeployCtx({
        manifest: {
          ...manifest,
          server: {
            ...manifest.server,
            tls: { certificates: [{ hostnames: ["*"], certFileEnv: "C", keyFileEnv: "K" }] },
          },
        },
      }),
    );
    const cloudManifest = JSON.parse(written.get("cloud-manifest.json") ?? "{}");
    assertEquals(cloudManifest.schema, 1);
    assertEquals(cloudManifest.slug, "shop-app");
    assertEquals(cloudManifest.region, "us-east");
    assertEquals(cloudManifest.kind, "production");
    assertEquals(cloudManifest.healthPath, "/_denext/health");
    assert(warnings.some((w) => w.includes("terminates TLS")));

    // deploy without auth fails
    const noCredsFile = join(paths.projectDir, "missing-creds.json");
    await assertRejects(
      () =>
        Promise.resolve(
          adapter.deploy!(
            makeDeployCtx({ vars: { DENEXT_CLOUD_CREDENTIALS: noCredsFile } }),
          ),
        ),
      Error,
      "not logged in to Denext Cloud",
    );

    // dry-run logs without hitting API
    const dryLogs: string[] = [];
    await adapter.deploy!(
      makeDeployCtx({
        dryRun: true,
        log: (m) => dryLogs.push(m),
        vars: { DENEXT_CLOUD_TOKEN: "dnx_live_testtoken123", DENEXT_CLOUD_URL: mock.url },
      }),
    );
    assert(dryLogs.some((l) => l.includes("would deploy shop-app (production)")));
    assertEquals(mock.state.projects.size, 0);

    // Production deploy creates project, packs tar.gz, uploads, streams logs, prints live URL
    logs.length = 0;
    await adapter.deploy!(
      makeDeployCtx({
        vars: { DENEXT_CLOUD_TOKEN: "dnx_live_testtoken123", DENEXT_CLOUD_URL: mock.url },
      }),
    );
    assert(mock.state.projects.has("shop-app"));
    assertEquals(mock.state.lastDeployMeta?.kind, "production");
    assertEquals(mock.state.lastDeployBytes?.[0], 0x1f);
    assert(logs.some((l) => l.includes("created Denext Cloud project")));
    assert(logs.some((l) => l.includes("live: https://shop-app.denext.app")));

    // Preview deploy with branch
    logs.length = 0;
    const previewAdapter = denextCloud({
      app: "shop-app",
      preview: true,
      branch: "feat/checkout",
      apiUrl: mock.url,
    });
    await previewAdapter.deploy!(
      makeDeployCtx({
        vars: { DENEXT_CLOUD_TOKEN: "dnx_live_testtoken123", DENEXT_CLOUD_URL: mock.url },
      }),
    );
    assertEquals(mock.state.lastDeployMeta?.kind, "preview");
    assertEquals(mock.state.lastDeployMeta?.branch, "feat/checkout");
    assert(logs.some((l) => l.includes("live: https://shop-app-feat-checkout.denext.app")));

    // Failed deployment raises error
    mock.state.deployFailNext = true;
    await assertRejects(
      () =>
        Promise.resolve(
          adapter.deploy!(
            makeDeployCtx({
              vars: { DENEXT_CLOUD_TOKEN: "dnx_live_testtoken123", DENEXT_CLOUD_URL: mock.url },
            }),
          ),
        ),
      Error,
      "health check timed out",
    );

    // Default adapter resolution: falls back to denext-cloud ONLY when logged in
    verifyDefaultAdapterFallback(paths.projectDir, noCredsFile);
  } finally {
    await mock.close();
    await Deno.remove(paths.projectDir, { recursive: true });
  }
});

function restoreEnvVar(name: string, prev: string | undefined): void {
  if (prev !== undefined) Deno.env.set(name, prev);
  else Deno.env.delete(name);
}

function verifyDefaultAdapterFallback(projectDir: string, noCredsFile: string): void {
  const barePaths = { projectDir, config: {} } as unknown as ProjectPaths;
  const prevToken = Deno.env.get("DENEXT_CLOUD_TOKEN");
  const prevCreds = Deno.env.get("DENEXT_CLOUD_CREDENTIALS");
  try {
    Deno.env.delete("DENEXT_CLOUD_TOKEN");
    Deno.env.set("DENEXT_CLOUD_CREDENTIALS", noCredsFile);
    assertEquals(resolveDeployAdapter(barePaths), null);

    Deno.env.set("DENEXT_CLOUD_TOKEN", "dnx_live_testtoken123");
    const fallback = resolveDeployAdapter(barePaths, undefined, {
      preview: true,
      branch: "pr-9",
      app: "custom-slug",
    });
    assertEquals(fallback?.name, "denext-cloud");

    const configuredPaths = {
      projectDir,
      config: { deploy: { adapter: denextCloud() } },
    } as unknown as ProjectPaths;
    assertEquals(
      resolveDeployAdapter(configuredPaths, undefined, { preview: true })?.name,
      "denext-cloud",
    );
    assertThrows(
      () => resolveDeployAdapter(barePaths, "docker", { preview: true }),
      Error,
      "--preview",
    );
  } finally {
    restoreEnvVar("DENEXT_CLOUD_TOKEN", prevToken);
    restoreEnvVar("DENEXT_CLOUD_CREDENTIALS", prevCreds);
  }
}

// -----------------------------------------------------------------------------
// 4. All CLI verbs (login, logout, whoami, env, logs, domains, db, build --cloud, ota publish)
// -----------------------------------------------------------------------------

Deno.test("denext-cloud CLI auth verbs: login (device & --token), whoami, logout", async () => {
  const mock = startMockCloudServer();
  const tmp = await Deno.makeTempDir({ prefix: "dnx-cloud-auth-" });
  const credFile = join(tmp, "credentials.json");
  const env = (k: string) => {
    if (k === "DENEXT_CLOUD_CREDENTIALS") return credFile;
    if (k === "DENEXT_CLOUD_URL") return mock.url;
    return undefined;
  };
  const noSleep = () => Promise.resolve();

  try {
    // 1. Device-code flow (interactive browser open + pending -> approved)
    let openedUrl = "";
    const out1 = captureIo();
    await runLogin(makeCtx([], { "api-url": mock.url }), {
      io: out1.io,
      env,
      sleep: noSleep,
      interactive: true,
      openBrowser: (u) => {
        openedUrl = u;
        return Promise.resolve(true);
      },
    });
    assertStringIncludes(openedUrl, "/device?code=ABCD-1234");
    assertStringIncludes(out1.lines.join("\n"), "ABCD-1234");
    assertStringIncludes(out1.lines.join("\n"), "dev@example.com");
    assertStringIncludes(out1.lines.join("\n"), "5 GB");

    // 2. whoami (human & --json)
    const whoOut = captureIo();
    await runWhoami(makeCtx([]), { io: whoOut.io, env });
    assertStringIncludes(whoOut.lines.join("\n"), "Acme Corp");
    assertStringIncludes(whoOut.lines.join("\n"), "15/month");

    const whoJson = captureIo();
    await runWhoami(makeCtx([], {}, { json: true }), { io: whoJson.io, env });
    assertEquals(JSON.parse(whoJson.lines[0]).user.email, "dev@example.com");

    // 3. login --token (direct verification + JSON output)
    const tokOut = captureIo();
    await runLogin(
      makeCtx([], { token: "dnx_live_testtoken123", "api-url": mock.url }, { json: true }),
      { io: tokOut.io, env },
    );
    assertEquals(JSON.parse(tokOut.lines[0]).ok, true);

    const tokHuman = captureIo();
    await runLogin(
      makeCtx([], { token: "dnx_live_testtoken123", "api-url": mock.url }),
      { io: tokHuman.io, env },
    );
    assertStringIncludes(tokHuman.lines.join("\n"), "Logged in to Denext Cloud");

    // 4. Device-code denied / expired / missing token error branches
    mock.state.devicePollMode = "deny";
    await assertRejects(
      () =>
        runLogin(makeCtx([], { "api-url": mock.url }), {
          io: captureIo().io,
          env,
          sleep: noSleep,
          interactive: false,
        }),
      Error,
      "denied",
    );

    mock.state.devicePollMode = "expire";
    await assertRejects(
      () =>
        runLogin(makeCtx([], { "api-url": mock.url }), {
          io: captureIo().io,
          env,
          sleep: noSleep,
          interactive: false,
        }),
      Error,
      "expired",
    );

    mock.state.devicePollMode = "no_token";
    await assertRejects(
      () =>
        runLogin(makeCtx([], { "api-url": mock.url }), {
          io: captureIo().io,
          env,
          sleep: noSleep,
          interactive: false,
        }),
      Error,
      "without returning an API token",
    );

    // 5. Device-code JSON output (uses real defaultSleep with 10ms mock interval)
    mock.state.devicePollMode = "approve";
    const devJson = captureIo();
    await runLogin(makeCtx([], { "api-url": mock.url }, { json: true }), {
      io: devJson.io,
      env,
      interactive: false,
    });
    assertEquals(JSON.parse(devJson.lines[0]).ok, true);

    // 6. logout (first removes, second reports not logged in, --json works)
    const lo1 = captureIo();
    await runLogout(makeCtx([]), { io: lo1.io, env });
    assertStringIncludes(lo1.lines[0], "Logged out");

    const lo2 = captureIo();
    await runLogout(makeCtx([]), { io: lo2.io, env });
    assertStringIncludes(lo2.lines[0], "Not currently logged in");

    const loJson = captureIo();
    await runLogout(makeCtx([], {}, { json: true }), { io: loJson.io, env });
    assertEquals(JSON.parse(loJson.lines[0]), { ok: true, removed: false });

    // 7. whoami while logged out fails
    await assertRejects(() => runWhoami(makeCtx([]), { io: captureIo().io, env }), Error, "login");

    // 8. browserCommand covers macOS, Windows, and Linux; Hobby tier formatting (<1GB, sleep on idle)
    assertEquals(browserCommand("https://cloud.denext.dev/device", "darwin"), [
      "open",
      "https://cloud.denext.dev/device",
    ]);
    assertEquals(browserCommand("https://cloud.denext.dev/device", "windows"), [
      "cmd",
      "/c",
      "start",
      "",
      "https://cloud.denext.dev/device",
    ]);
    assertEquals(browserCommand("https://cloud.denext.dev/device", "linux"), [
      "xdg-open",
      "https://cloud.denext.dev/device",
    ]);

    const hobbyUser: UserSummary = {
      ...MOCK_USER,
      plan: "hobby",
      limits: {
        ...MOCK_USER.limits,
        tier: "hobby",
        maxApps: 1,
        alwaysOn: false,
        idleSleepSeconds: 900,
        customDomains: false,
        previews: false,
        dbStorageMb: 250,
        cloudBuildsPerMonth: 0,
        otaEnabled: false,
      },
    };
    const hobbyFetch: typeof fetch = (input) => {
      const u = String(input);
      if (u.endsWith("/v1/auth/device/start")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              deviceCode: "d2",
              userCode: "WXYZ-5678",
              verificationUri: `${mock.url}/device`,
              verificationUriComplete: `${mock.url}/device?code=WXYZ-5678`,
              expiresIn: 0,
              interval: 0.01,
            }),
            { headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (u.endsWith("/v1/auth/device/poll")) {
        return Promise.resolve(
          new Response(JSON.stringify({ status: "pending" }), {
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      if (u.endsWith("/v1/whoami")) {
        return Promise.resolve(
          new Response(JSON.stringify({ user: hobbyUser }), {
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response("server error", { status: 500 }));
    };
    const hobbyOut = captureIo();
    await runLogin(makeCtx([], { token: "dnx_live_hobby", "api-url": mock.url }), {
      io: hobbyOut.io,
      env,
      fetchFn: hobbyFetch,
    });
    assertStringIncludes(hobbyOut.lines.join("\n"), "250 MB");
    assertStringIncludes(hobbyOut.lines.join("\n"), "sleep on idle");
    assertStringIncludes(hobbyOut.lines.join("\n"), "domains=no, previews=no, ota=no");

    // Client non-JSON error body + getProject non-404 rethrow + SSE raw/tail/comment lines
    const errClient = new DenextCloudClient({
      apiUrl: mock.url,
      token: "dnx_live_x",
      fetchFn: hobbyFetch,
    });
    await assertRejects(() => errClient.getProject("boom"), DenextCloudError, "API error (500)");

    const rawSseClient = new DenextCloudClient({
      apiUrl: mock.url,
      token: "dnx_live_x",
      fetchFn: () =>
        Promise.resolve(
          new Response(
            ': comment\n\nevent: log\ndata: plain-text-line\n\nevent: done\ndata: {"status":"live"}',
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          ),
        ),
    });
    const rawLines: string[] = [];
    const rawRes = await rawSseClient.streamDeploymentLogs("dep_raw", (l) => rawLines.push(l));
    assertEquals(rawLines, ["plain-text-line"]);
    assertEquals(rawRes.status, "live");

    // In-process CommandSpec.run smoke (exercises wrapper functions directly)
    const prevCred = Deno.env.get("DENEXT_CLOUD_CREDENTIALS");
    const prevUrl = Deno.env.get("DENEXT_CLOUD_URL");
    const prevTok = Deno.env.get("DENEXT_CLOUD_TOKEN");
    const origLog = console.log;
    const origErr = console.error;
    const silenced: string[] = [];
    console.log = (s: unknown) => silenced.push(String(s));
    console.error = (s: unknown) => silenced.push(String(s));
    try {
      Deno.env.set("DENEXT_CLOUD_CREDENTIALS", credFile);
      Deno.env.set("DENEXT_CLOUD_URL", mock.url);
      Deno.env.delete("DENEXT_CLOUD_TOKEN");
      await loginCommand.run(makeCtx([], { token: "dnx_live_testtoken123", "api-url": mock.url }));
      await whoamiCommand.run(makeCtx([]));
      await envCommand.run(makeCtx(["ls"], { app: "inproc" }));
      await domainsCommand.run(makeCtx(["ls"], { app: "inproc" }));
      // Seed a deployment for in-process logsCommand.run
      const c = new DenextCloudClient({ apiUrl: mock.url, token: "dnx_live_testtoken123" });
      await c.ensureProject({ slug: "inproc" });
      await c.createDeployment("inproc", await gzipCompress(TEXT_ENCODER.encode("z")), {
        kind: "production",
      });
      await logsCommand.run(makeCtx([], { app: "inproc" }));
      await logoutCommand.run(makeCtx([]));
    } finally {
      console.log = origLog;
      console.error = origErr;
      if (prevCred !== undefined) Deno.env.set("DENEXT_CLOUD_CREDENTIALS", prevCred);
      else Deno.env.delete("DENEXT_CLOUD_CREDENTIALS");
      if (prevUrl !== undefined) Deno.env.set("DENEXT_CLOUD_URL", prevUrl);
      else Deno.env.delete("DENEXT_CLOUD_URL");
      if (prevTok !== undefined) Deno.env.set("DENEXT_CLOUD_TOKEN", prevTok);
      else Deno.env.delete("DENEXT_CLOUD_TOKEN");
    }
  } finally {
    await mock.close();
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("denext-cloud CLI ops: env, logs, domains, db snapshots/restore, build --cloud, ota publish", async () => {
  const mock = startMockCloudServer();
  const dir = await Deno.makeTempDir({ prefix: "dnx-cloud-ops-" });
  const env = (k: string) => {
    if (k === "DENEXT_CLOUD_TOKEN") return "dnx_live_testtoken123";
    if (k === "DENEXT_CLOUD_URL") return mock.url;
    return undefined;
  };
  const noAuthEnv = (k: string) =>
    k === "DENEXT_CLOUD_CREDENTIALS" ? join(dir, "nope.json") : undefined;

  try {
    // Seed a project + deployment on mock server
    const client = new DenextCloudClient({ apiUrl: mock.url, token: "dnx_live_testtoken123" });
    await client.createProject({ slug: "myapp" });
    assertEquals((await client.listProjects()).length, 1);

    // Unauthorized client error path
    const unauth = new DenextCloudClient({ apiUrl: mock.url });
    await assertRejects(() => unauth.whoami(), DenextCloudError, "Not logged in");
    const badTok = new DenextCloudClient({ apiUrl: mock.url, token: "dnx_live_wrong" });
    await assertRejects(() => badTok.whoami(), DenextCloudError, "Invalid API token");

    // --- env ---
    const envEmpty = captureIo();
    await runEnv(makeCtx(["ls"], { app: "myapp" }), { io: envEmpty.io, env });
    assertStringIncludes(envEmpty.lines[0], "No environment variables");

    const envSet = captureIo();
    await runEnv(makeCtx(["set", "API_KEY=s3cr3t", "MODE=prod"], { app: "myapp" }), {
      io: envSet.io,
      env,
    });
    assertStringIncludes(envSet.lines.join("\n"), "set API_KEY on myapp");

    const envLs = captureIo();
    await runEnv(makeCtx(["ls"], { app: "myapp" }), { io: envLs.io, env });
    assertStringIncludes(envLs.lines.join("\n"), "API_KEY");

    const envJson = captureIo();
    await runEnv(makeCtx(["ls"], { app: "myapp" }, { json: true }), { io: envJson.io, env });
    assertEquals(JSON.parse(envJson.lines[0]).env.length, 2);

    const envSetJson = captureIo();
    await runEnv(makeCtx(["set", "FOO=bar"], { app: "myapp" }, { json: true }), {
      io: envSetJson.io,
      env,
    });
    assertEquals(JSON.parse(envSetJson.lines[0]).updated[0].key, "FOO");

    const envRm = captureIo();
    await runEnv(makeCtx(["rm", "MODE"], { app: "myapp" }), { io: envRm.io, env });
    assertStringIncludes(envRm.lines[0], "removed MODE");

    const envRmJson = captureIo();
    await runEnv(makeCtx(["rm", "FOO"], { app: "myapp" }, { json: true }), {
      io: envRmJson.io,
      env,
    });
    assertEquals(JSON.parse(envRmJson.lines[0]).removed, "FOO");

    await assertRejects(
      () => runEnv(makeCtx(["set"], { app: "myapp" }), { env }),
      Error,
      "KEY=VALUE",
    );
    await assertRejects(
      () => runEnv(makeCtx(["set", "NOEQUALS"], { app: "myapp" }), { env }),
      Error,
      "KEY=VALUE",
    );
    await assertRejects(
      () => runEnv(makeCtx(["rm"], { app: "myapp" }), { env }),
      Error,
      "variable name",
    );
    await assertRejects(
      () => runEnv(makeCtx(["bogus"], { app: "myapp" }), { env }),
      Error,
      "unknown action",
    );
    await assertRejects(
      () => runEnv(makeCtx(["ls"], { app: "myapp" }), { env: noAuthEnv }),
      Error,
      "Not logged in",
    );

    // --- logs ---
    await assertRejects(
      () => runLogs(makeCtx([], { app: "myapp" }), { env }),
      Error,
      "no deployments",
    );

    const dep = await client.createDeployment(
      "myapp",
      await gzipCompress(TEXT_ENCODER.encode("x")),
      {
        kind: "production",
      },
    );
    const logsOut = captureIo();
    await runLogs(makeCtx([], { app: "myapp", follow: true }), { io: logsOut.io, env });
    assertStringIncludes(logsOut.lines.join("\n"), "Streaming logs");
    assertStringIncludes(logsOut.lines.join("\n"), "live at https://myapp.denext.app");

    const logsJson = captureIo();
    await runLogs(makeCtx([], { app: "myapp", deployment: dep.id }, { json: true }), {
      io: logsJson.io,
      env,
    });
    assertEquals(JSON.parse(logsJson.lines[0]).status, "live");

    // JSON log response fallback
    mock.state.logsJsonMode = true;
    const logsFallback = captureIo();
    await runLogs(makeCtx([], { app: "myapp", deployment: dep.id }), { io: logsFallback.io, env });
    assertStringIncludes(logsFallback.lines.join("\n"), "unpacked bundle");
    mock.state.logsJsonMode = false;

    // --- domains ---
    const domEmpty = captureIo();
    await runDomains(makeCtx(["ls"], { app: "myapp" }), { io: domEmpty.io, env });
    assertStringIncludes(domEmpty.lines[0], "No custom domains");

    const domAdd = captureIo();
    await runDomains(makeCtx(["add", "app.example.com"], { app: "myapp" }), { io: domAdd.io, env });
    assertStringIncludes(domAdd.lines.join("\n"), "_denext.app.example.com");

    const domLs1 = captureIo();
    await runDomains(makeCtx(["ls"], { app: "myapp" }), { io: domLs1.io, env });
    assertStringIncludes(domLs1.lines.join("\n"), "pending TXT");

    const domVerify = captureIo();
    await runDomains(makeCtx(["verify", "app.example.com"], { app: "myapp" }), {
      io: domVerify.io,
      env,
    });
    assertStringIncludes(domVerify.lines[0], "Verified app.example.com");

    const domLsJson = captureIo();
    await runDomains(makeCtx(["ls"], { app: "myapp" }, { json: true }), { io: domLsJson.io, env });
    assertEquals(JSON.parse(domLsJson.lines[0]).domains[0].verified, true);

    const domAddJson = captureIo();
    await runDomains(makeCtx(["add", "two.example.com"], { app: "myapp" }, { json: true }), {
      io: domAddJson.io,
      env,
    });
    assertEquals(JSON.parse(domAddJson.lines[0]).domain.hostname, "two.example.com");

    const domVerifyJson = captureIo();
    await runDomains(makeCtx(["verify", "two.example.com"], { app: "myapp" }, { json: true }), {
      io: domVerifyJson.io,
      env,
    });
    assertEquals(JSON.parse(domVerifyJson.lines[0]).verified, true);

    const domRm = captureIo();
    await runDomains(makeCtx(["rm", "app.example.com"], { app: "myapp" }), { io: domRm.io, env });
    assertStringIncludes(domRm.lines[0], "Removed app.example.com");

    const domRmJson = captureIo();
    await runDomains(makeCtx(["rm", "two.example.com"], { app: "myapp" }, { json: true }), {
      io: domRmJson.io,
      env,
    });
    assertEquals(JSON.parse(domRmJson.lines[0]).removed, "two.example.com");

    await assertRejects(
      () => runDomains(makeCtx(["add"], { app: "myapp" }), { env }),
      Error,
      "hostname",
    );
    await assertRejects(
      () => runDomains(makeCtx(["verify"], { app: "myapp" }), { env }),
      Error,
      "hostname",
    );
    await assertRejects(
      () => runDomains(makeCtx(["rm"], { app: "myapp" }), { env }),
      Error,
      "hostname",
    );
    await assertRejects(
      () => runDomains(makeCtx(["wat"], { app: "myapp" }), { env }),
      Error,
      "unknown action",
    );

    // --- db backup / snapshots / restore (including via DB_ACTIONS) ---
    const snapEmpty = captureIo();
    await runCloudDbSnapshots(makeCtx(["snapshots"], { app: "myapp" }), dir, {
      io: snapEmpty.io,
      env,
    });
    assertStringIncludes(snapEmpty.lines[0], "No DB snapshots");

    const bk = captureIo();
    await runCloudDbBackup(makeCtx(["backup"], { app: "myapp", label: "pre-release" }), dir, {
      io: bk.io,
      env,
    });
    assertStringIncludes(bk.lines[0], "pre-release");

    const bkJson = captureIo();
    await runCloudDbBackup(makeCtx(["backup"], { app: "myapp" }, { json: true }), dir, {
      io: bkJson.io,
      env,
    });
    const snapId = JSON.parse(bkJson.lines[0]).snapshot.id as string;

    const snapsOut = captureIo();
    await runCloudDbSnapshots(makeCtx(["snapshots"], { app: "myapp" }), dir, {
      io: snapsOut.io,
      env,
    });
    assertStringIncludes(snapsOut.lines.join("\n"), snapId);

    const snapsJson = captureIo();
    await runCloudDbSnapshots(makeCtx(["snapshots"], { app: "myapp" }, { json: true }), dir, {
      io: snapsJson.io,
      env,
    });
    assertEquals(JSON.parse(snapsJson.lines[0]).snapshots.length, 2);

    const restSnap = captureIo();
    await runCloudDbRestore(makeCtx(["restore"], { app: "myapp", snapshot: snapId }), dir, {
      io: restSnap.io,
      env,
    });
    assertStringIncludes(restSnap.lines[0], `snapshot: ${snapId}`);

    const restPitr = captureIo();
    await runCloudDbRestore(
      makeCtx(["restore"], { app: "myapp", timestamp: "2026-01-01T00:00:00Z" }, { json: true }),
      dir,
      { io: restPitr.io, env },
    );
    assertEquals(JSON.parse(restPitr.lines[0]).mode, "pitr");

    await assertRejects(
      () => runCloudDbRestore(makeCtx(["restore"], { app: "myapp" }), dir, { env }),
      Error,
      "--snapshot",
    );
    await assertRejects(
      () =>
        runCloudDbRestore(
          makeCtx(["restore"], {
            app: "myapp",
            snapshot: snapId,
            timestamp: "2026-01-01T00:00:00Z",
          }),
          dir,
          { env },
        ),
      Error,
      "not both",
    );

    // Verify DB_ACTIONS wiring directly
    const dbActLines: string[] = [];
    await DB_ACTIONS.snapshots({
      ctx: makeCtx(["snapshots"], { app: "myapp" }),
      projectDir: dir,
      io: { log: (l) => dbActLines.push(l), error: (l) => dbActLines.push(l) },
      env,
      stdin: () => Promise.resolve(""),
    });
    assertStringIncludes(dbActLines.join("\n"), snapId);

    // --- build --cloud ---
    await Deno.writeTextFile(join(dir, "deno.json"), "{}\n");
    const bldOut = captureIo();
    await runCloudBuild(makeCtx([], { cloud: true, target: "ios", app: "myapp" }), dir, {
      io: bldOut.io,
      env,
    });
    assertStringIncludes(bldOut.lines.join("\n"), "building ios");
    assertStringIncludes(bldOut.lines.join("\n"), "Artifact: https://cloud.denext.dev/artifacts/");

    const bldJson = captureIo();
    await runCloudBuild(
      makeCtx([], { cloud: true, target: "android", app: "myapp" }, { json: true }),
      dir,
      { io: bldJson.io, env },
    );
    assertEquals(JSON.parse(bldJson.lines[0]).build.target, "android");

    await assertRejects(
      () =>
        runCloudBuild(makeCtx([], { cloud: true, target: "solaris", app: "myapp" }), dir, { env }),
      Error,
      "--target",
    );
    mock.state.buildFailNext = true;
    await assertRejects(
      () =>
        runCloudBuild(makeCtx([], { cloud: true, target: "macos", app: "myapp" }), dir, {
          io: captureIo().io,
          env,
        }),
      Error,
      "xcodebuild exit 65",
    );

    // --- ota publish --cloud ---
    await assertRejects(
      () => runCloudOtaPublish(makeCtx(["publish"], { app: "myapp" }, { cwd: dir }), { env }),
      Error,
      "--cloud",
    );
    await assertRejects(
      () =>
        runCloudOtaPublish(
          makeCtx(["publish", "out"], { cloud: true, app: "myapp" }, { cwd: dir }),
          {
            env,
          },
        ),
      Error,
      "OTA manifest not found",
    );

    await Deno.mkdir(join(dir, "out", "_denext"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "out", "_denext", "ota.json"),
      JSON.stringify({ version: "2026.01.01-abc", signature: "sig_p256_demo", files: [] }),
    );
    const otaOut = captureIo();
    await runCloudOtaPublish(
      makeCtx(["publish", "out"], { cloud: true, channel: "beta", app: "myapp" }, { cwd: dir }),
      { io: otaOut.io, env },
    );
    assertStringIncludes(otaOut.lines.join("\n"), "beta v2026.01.01-abc");
    assertEquals(mock.state.otaReleases[0].signature, "sig_p256_demo");

    const otaJson = captureIo();
    await runCloudOtaPublish(
      makeCtx(["publish", "out"], { cloud: true, app: "myapp" }, { cwd: dir, json: true }),
      { io: otaJson.io, env },
    );
    assertEquals(JSON.parse(otaJson.lines[0]).release.channel, "production");
  } finally {
    await mock.close();
    await Deno.remove(dir, { recursive: true });
  }
});

// -----------------------------------------------------------------------------
// 5. End-to-end CLI subprocess smoke test through cli.ts
// -----------------------------------------------------------------------------

Deno.test("cli.ts: denext login / whoami / deploy / env / logs / domains / db / build --cloud / ota publish / logout", async () => {
  const mock = startMockCloudServer();
  const dir = await Deno.makeTempDir({ prefix: "dnx-cloud-e2e-" });
  const credFile = join(dir, "credentials.json");
  const cliPath = fromFileUrl(new URL("../cli.ts", import.meta.url));

  await Deno.mkdir(join(dir, ".denext"), { recursive: true });
  await Deno.mkdir(join(dir, "out", "_denext"), { recursive: true });
  await Deno.writeTextFile(join(dir, "deno.json"), '{"name":"e2eapp"}\n');
  await Deno.writeTextFile(
    join(dir, "out", "_denext", "ota.json"),
    JSON.stringify({ version: "1.0.0", files: [] }),
  );

  const runCli = async (...args: string[]) => {
    const out = await boundedOutput(Deno.execPath(), {
      args: ["run", "-A", cliPath, ...args, "--cwd", dir],
      env: {
        NO_COLOR: "1",
        DENEXT_DENO: Deno.execPath(),
        DENEXT_CLOUD_CREDENTIALS: credFile,
        DENEXT_CLOUD_URL: mock.url,
        DENEXT_CLOUD_NO_OPEN: "1",
      },
    });
    return {
      code: out.code,
      stdout: TEXT_DECODER.decode(out.stdout),
      stderr: TEXT_DECODER.decode(out.stderr),
    };
  };

  try {
    const login = await runCli("login", "--token", "dnx_live_testtoken123", "--api-url", mock.url);
    assertEquals(login.code, 0, login.stderr);
    assertStringIncludes(login.stdout, "dev@example.com");

    const who = await runCli("whoami");
    assertEquals(who.code, 0, who.stderr);
    assertStringIncludes(who.stdout, "Acme Corp");

    const deploy = await runCli("deploy", "--preset", "denext-cloud", "--app", "e2eapp");
    assertEquals(deploy.code, 0, deploy.stderr);
    assertStringIncludes(deploy.stdout, "https://e2eapp.denext.app");

    const preview = await runCli(
      "deploy",
      "--preset",
      "denext-cloud",
      "--preview",
      "--branch",
      "pr-42",
      "--app",
      "e2eapp",
    );
    assertEquals(preview.code, 0, preview.stderr);
    assertStringIncludes(preview.stdout, "https://e2eapp-pr-42.denext.app");

    const envSet = await runCli("env", "set", "GREETING=hello", "--app", "e2eapp");
    assertEquals(envSet.code, 0, envSet.stderr);
    assertStringIncludes(envSet.stdout, "set GREETING on e2eapp");

    const logs = await runCli("logs", "--app", "e2eapp");
    assertEquals(logs.code, 0, logs.stderr);
    assertStringIncludes(logs.stdout, "live at https://e2eapp-pr-42.denext.app");

    const domAdd = await runCli("domains", "add", "e2e.example.com", "--app", "e2eapp");
    assertEquals(domAdd.code, 0, domAdd.stderr);
    assertStringIncludes(domAdd.stdout, "_denext.e2e.example.com");

    const dbSnap = await runCli("db", "backup", "--label", "e2e", "--app", "e2eapp");
    assertEquals(dbSnap.code, 0, dbSnap.stderr);
    assertStringIncludes(dbSnap.stdout, "Created DB snapshot");

    const cbuild = await runCli("build", "--cloud", "--target", "linux", "--app", "e2eapp");
    assertEquals(cbuild.code, 0, cbuild.stderr);
    assertStringIncludes(cbuild.stdout, "building linux");

    const ota = await runCli(
      "ota",
      "publish",
      "--cloud",
      "out",
      "--channel",
      "prod",
      "--app",
      "e2eapp",
    );
    assertEquals(ota.code, 0, ota.stderr);
    assertStringIncludes(ota.stdout, "Published OTA release");

    const logout = await runCli("logout");
    assertEquals(logout.code, 0, logout.stderr);
    assertStringIncludes(logout.stdout, "Logged out");
  } finally {
    await mock.close();
    await Deno.remove(dir, { recursive: true });
  }
});
