// Denext Cloud credentials store, pure-TS POSIX ustar `.tar.gz` bundle packer, and typed HTTP/SSE
// API client (`cloud.denext.dev`). Build/CLI-only; never imported by a shipped client bundle.

import { encodeBase64 } from "@std/encoding/base64";
import { encodeHex } from "@std/encoding/hex";
import { dirname, join, relative } from "@std/path";

/** Default Denext Cloud API origin. */
export const DENEXT_CLOUD_DEFAULT_API_URL = "https://cloud.denext.dev";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

/** Billing tier reported by Denext Cloud. */
export type PlanTier = "hobby" | "pro" | "team";

/** Quota limits enforced for a Denext Cloud billing tier. */
export interface TierLimits {
  readonly tier: PlanTier;
  readonly priceUsdMonthly: number;
  readonly maxApps: number;
  readonly alwaysOn: boolean;
  readonly idleSleepSeconds: number | null;
  readonly customDomains: boolean;
  readonly previews: boolean;
  readonly regionSelect: boolean;
  readonly dbStorageMb: number;
  readonly litestreamR2: boolean;
  readonly pitrBackups: boolean;
  readonly cloudBuildsPerMonth: number;
  readonly otaEnabled: boolean;
  readonly ramLimitMb: number;
  readonly cpuLimit: number;
  readonly pidsLimit: number;
}

/** Authenticated user and workspace summary returned by `/v1/whoami`. */
export interface UserSummary {
  readonly id: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly orgId: string;
  readonly orgName: string;
  readonly plan: PlanTier;
  readonly limits: TierLimits;
  readonly createdAt: string;
}

/** A Denext Cloud project record. */
export interface ProjectRecord {
  readonly id: string;
  readonly orgId: string;
  readonly slug: string;
  readonly name: string;
  readonly region: string;
  readonly runtimeVersion: string;
  readonly defaultUrl: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Deployment kind on Denext Cloud. */
export type DeploymentKind = "production" | "preview";

/** Deployment lifecycle state. */
export type DeploymentStatus =
  | "uploading"
  | "queued"
  | "building"
  | "deploying"
  | "live"
  | "sleeping"
  | "failed"
  | "superseded";

/** A Denext Cloud deployment record. */
export interface DeploymentRecord {
  readonly id: string;
  readonly projectId: string;
  readonly projectSlug: string;
  readonly kind: DeploymentKind;
  readonly branch: string | null;
  readonly hostname: string;
  readonly url: string;
  readonly runtimeVersion: string;
  readonly bundleSha256: string;
  readonly bundleBytes: number;
  readonly status: DeploymentStatus;
  readonly runnerNodeId: string | null;
  readonly containerId: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly liveAt: string | null;
}

/** Metadata for a stored encrypted environment variable. */
export interface EnvVarMetadata {
  readonly key: string;
  readonly updatedAt: string;
}

/** Custom domain record attached to a project. */
export interface DomainRecord {
  readonly id: string;
  readonly projectId: string;
  readonly hostname: string;
  readonly verificationToken: string;
  readonly txtRecordName: string;
  readonly verified: boolean;
  readonly createdAt: string;
  readonly verifiedAt: string | null;
}

/** Managed database snapshot record. */
export interface DbSnapshotRecord {
  readonly id: string;
  readonly projectId: string;
  readonly label: string | null;
  readonly r2Key: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly createdAt: string;
}

/** Result returned by `/v1/apps/:slug/db/restore`. */
export interface DbRestoreResult {
  readonly ok: boolean;
  readonly mode: "pitr" | "snapshot";
  readonly projectId: string;
  readonly slug: string;
  readonly snapshotId?: string;
  readonly r2Key?: string;
  readonly timestamp?: string;
}

/** Supported Denext Cloud remote build targets. */
export type CloudBuildTarget = "ios" | "android" | "macos" | "windows" | "linux";

/** Canonical list of supported remote cloud build targets. */
export const CLOUD_BUILD_TARGETS: readonly CloudBuildTarget[] = [
  "ios",
  "android",
  "macos",
  "windows",
  "linux",
];

/** Cloud build status. */
export type CloudBuildStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";

/** A Denext Cloud build record. */
export interface CloudBuildRecord {
  readonly id: string;
  readonly projectId: string;
  readonly target: CloudBuildTarget;
  readonly status: CloudBuildStatus;
  readonly bundleSha256: string;
  readonly artifactUrl: string | null;
  readonly durationSecs: number | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly finishedAt: string | null;
}

/** A published Denext Cloud OTA release record. */
export interface OtaReleaseRecord {
  readonly id: string;
  readonly projectId: string;
  readonly channel: string;
  readonly version: string;
  readonly runtimeVersion: string;
  readonly manifestSha256: string;
  readonly r2Prefix: string;
  readonly signature: string;
  readonly createdAt: string;
}

/** Response from `POST /v1/auth/device/start`. */
export interface DeviceStartResponse {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly verificationUriComplete: string;
  readonly expiresIn: number;
  readonly interval: number;
}

/** Response from `POST /v1/auth/device/poll`. */
export interface DevicePollResponse {
  readonly status: "pending" | "approved" | "expired" | "denied";
  readonly token?: string;
  readonly tokenName?: string;
  readonly user?: UserSummary;
}

/** Metadata sent in `x-denext-deploy-meta` when uploading a deployment bundle. */
export interface DeployBundleMeta {
  readonly kind: DeploymentKind;
  readonly branch?: string;
  readonly runtimeVersion?: string;
  readonly startCommand?: readonly string[];
  readonly healthPath?: string;
}

/** Final status and collected lines from a log stream. */
export interface SseLogResult {
  readonly status: string;
  readonly lines: string[];
}

/** Stored Denext Cloud CLI credentials (`~/.config/denext/credentials.json`). */
export interface CloudCredentials {
  readonly token: string;
  readonly apiUrl: string;
  readonly email?: string;
  readonly orgName?: string;
  readonly updatedAt: string;
}

/** Env-lookup function signature (defaults to `Deno.env.get`). */
export type CloudEnvGet = (name: string) => string | undefined;

/** Error raised when the Denext Cloud API returns a non-2xx response or auth is missing. */
export class DenextCloudError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "DenextCloudError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const defaultEnv: CloudEnvGet = (name) => Deno.env.get(name);

/** Normalize an API origin by removing trailing slashes. */
export function normalizeApiUrl(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DENEXT_CLOUD_DEFAULT_API_URL;
  return trimmed.replace(/\/+$/, "");
}

/**
 * Resolve the path to the Denext Cloud credentials file.
 * Respects `DENEXT_CLOUD_CREDENTIALS`, then `XDG_CONFIG_HOME`, then `~/.config/denext/credentials.json`.
 */
export function cloudCredentialsPath(env: CloudEnvGet = defaultEnv): string {
  const override = env("DENEXT_CLOUD_CREDENTIALS")?.trim();
  if (override) return override;
  const xdg = env("XDG_CONFIG_HOME")?.trim();
  if (xdg) return join(xdg, "denext", "credentials.json");
  const home = env("HOME")?.trim() || env("USERPROFILE")?.trim();
  return home
    ? join(home, ".config", "denext", "credentials.json")
    : join(".config", "denext", "credentials.json");
}

function parseCredentials(raw: string): CloudCredentials | null {
  try {
    const parsed = JSON.parse(raw) as Partial<CloudCredentials> | null;
    if (!parsed || typeof parsed.token !== "string" || !parsed.token.trim()) return null;
    return {
      token: parsed.token.trim(),
      apiUrl: normalizeApiUrl(parsed.apiUrl),
      ...(typeof parsed.email === "string" ? { email: parsed.email } : {}),
      ...(typeof parsed.orgName === "string" ? { orgName: parsed.orgName } : {}),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
    };
  } catch {
    return null;
  }
}

/** Read stored Denext Cloud credentials from disk, or `null` when absent or malformed. */
export async function readCloudCredentials(
  env: CloudEnvGet = defaultEnv,
): Promise<CloudCredentials | null> {
  try {
    return parseCredentials(await Deno.readTextFile(cloudCredentialsPath(env)));
  } catch {
    return null;
  }
}

/** Persist Denext Cloud credentials with owner-only (`0600`) file permissions on Unix. */
export async function writeCloudCredentials(
  creds: Omit<CloudCredentials, "updatedAt"> & { readonly updatedAt?: string },
  env: CloudEnvGet = defaultEnv,
): Promise<string> {
  const path = cloudCredentialsPath(env);
  await Deno.mkdir(dirname(path), { recursive: true });
  const payload: CloudCredentials = {
    token: creds.token.trim(),
    apiUrl: normalizeApiUrl(creds.apiUrl),
    ...(creds.email ? { email: creds.email } : {}),
    ...(creds.orgName ? { orgName: creds.orgName } : {}),
    updatedAt: creds.updatedAt ?? new Date().toISOString(),
  };
  await Deno.writeTextFile(path, JSON.stringify(payload, null, 2) + "\n");
  if (Deno.build.os !== "windows") {
    await Deno.chmod(path, 0o600);
  }
  return path;
}

/** Delete stored Denext Cloud credentials; resolves to `true` if a file was removed. */
export async function clearCloudCredentials(env: CloudEnvGet = defaultEnv): Promise<boolean> {
  try {
    await Deno.remove(cloudCredentialsPath(env));
    return true;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
}

/** Whether Denext Cloud credentials are available via `DENEXT_CLOUD_TOKEN` or `credentials.json`. */
export function isLoggedInToCloud(env: CloudEnvGet = defaultEnv): boolean {
  if (env("DENEXT_CLOUD_TOKEN")?.trim()) return true;
  try {
    return parseCredentials(Deno.readTextFileSync(cloudCredentialsPath(env))) !== null;
  } catch {
    return false;
  }
}

/** Resolve active Denext Cloud auth token and API URL from explicit options, env, and credentials file. */
export async function resolveCloudAuth(
  options: { readonly apiUrl?: string; readonly token?: string; readonly env?: CloudEnvGet } = {},
): Promise<{ readonly apiUrl: string; readonly token: string | null }> {
  const env = options.env ?? defaultEnv;
  const stored = await readCloudCredentials(env);
  const token = options.token?.trim() || env("DENEXT_CLOUD_TOKEN")?.trim() || stored?.token || null;
  const apiUrl = normalizeApiUrl(
    options.apiUrl ?? env("DENEXT_CLOUD_URL") ?? stored?.apiUrl ?? DENEXT_CLOUD_DEFAULT_API_URL,
  );
  return { apiUrl, token };
}

// -----------------------------------------------------------------------------
// Pure-TS POSIX ustar .tar.gz packer (zero external tar binary dependency)
// -----------------------------------------------------------------------------

/** One regular file entry to include in a ustar tar archive. */
export interface TarEntry {
  readonly path: string;
  readonly data: Uint8Array;
  readonly mode?: number;
  readonly mtime?: number;
}

const TAR_BLOCK = 512;

function writeAscii(buf: Uint8Array, offset: number, length: number, value: string): void {
  const bytes = TEXT_ENCODER.encode(value);
  buf.set(bytes.subarray(0, length), offset);
}

function writeOctal(buf: Uint8Array, offset: number, length: number, value: number): void {
  const str = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0");
  writeAscii(buf, offset, length - 1, str);
  buf[offset + length - 1] = 0;
}

function splitUstarPath(path: string): { readonly name: string; readonly prefix: string } {
  const normalized = path.replaceAll("\\", "/").replace(/^\/+/, "");
  if (TEXT_ENCODER.encode(normalized).byteLength <= 100) {
    return { name: normalized, prefix: "" };
  }
  const slash = normalized.lastIndexOf("/");
  if (slash > 0) {
    const prefix = normalized.slice(0, slash);
    const name = normalized.slice(slash + 1);
    if (
      TEXT_ENCODER.encode(prefix).byteLength <= 155 &&
      TEXT_ENCODER.encode(name).byteLength <= 100
    ) {
      return { name, prefix };
    }
  }
  throw new Error(`denext: tar entry path exceeds POSIX ustar limit: "${normalized}"`);
}

function createUstarHeader(entry: TarEntry): Uint8Array {
  const header = new Uint8Array(TAR_BLOCK);
  const { name, prefix } = splitUstarPath(entry.path);
  writeAscii(header, 0, 100, name);
  writeOctal(header, 100, 8, entry.mode ?? 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, entry.data.byteLength);
  writeOctal(header, 136, 12, entry.mtime ?? Math.floor(Date.now() / 1000));
  header.fill(0x20, 148, 156); // spaces during checksum computation
  header[156] = 0x30; // '0' regular file
  writeAscii(header, 257, 6, "ustar\0");
  writeAscii(header, 263, 2, "00");
  if (prefix) writeAscii(header, 345, 155, prefix);

  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) sum += header[i];
  const chk = sum.toString(8).padStart(6, "0");
  writeAscii(header, 148, 6, chk);
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

/** Encode regular file entries into a deterministic POSIX ustar `.tar` byte array. */
export function createUstarTar(entries: readonly TarEntry[]): Uint8Array<ArrayBuffer> {
  const sorted = [...entries].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  let total = TAR_BLOCK * 2; // two zero EOF blocks
  for (const entry of sorted) {
    const padded = Math.ceil(entry.data.byteLength / TAR_BLOCK) * TAR_BLOCK;
    total += TAR_BLOCK + padded;
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const entry of sorted) {
    out.set(createUstarHeader(entry), offset);
    offset += TAR_BLOCK;
    out.set(entry.data, offset);
    offset += Math.ceil(entry.data.byteLength / TAR_BLOCK) * TAR_BLOCK;
  }
  return out;
}

/** Gzip-compress bytes using Web standard `CompressionStream("gzip")`. */
export async function gzipCompress(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
  copy.set(data);
  const stream = new Blob([copy]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Compute lowercase hex SHA-256 of bytes. */
export async function sha256HexBytes(data: Uint8Array): Promise<string> {
  const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
  copy.set(data);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return encodeHex(new Uint8Array(digest));
}

const DEFAULT_DEPLOY_ENTRIES: readonly string[] = [
  ".denext",
  "deno.json",
  "deno.jsonc",
  "denext.config.ts",
  "denext.config.mts",
  "denext.config.js",
  "denext.config.mjs",
  "public",
  "package.json",
  "deploy-manifest.json",
];

const SOURCE_SKIP_DIRS = new Set([
  ".git",
  ".denext",
  ".deno",
  "node_modules",
  "dist",
  "out",
  "coverage",
]);

function shouldSkipPackPath(relPath: string, skipRelPrefixes: readonly string[]): boolean {
  if (relPath === ".denext/.denext-lock" || relPath.startsWith(".denext/.denext-lock-")) {
    return true;
  }
  return skipRelPrefixes.some((p) => relPath === p || relPath.startsWith(`${p}/`));
}

async function walkFiles(
  rootDir: string,
  currentDir: string,
  skipRelPrefixes: readonly string[],
  skipDirNames: ReadonlySet<string>,
  out: Map<string, TarEntry>,
): Promise<void> {
  for await (const dirEntry of Deno.readDir(currentDir)) {
    const fullPath = join(currentDir, dirEntry.name);
    const relPath = relative(rootDir, fullPath).replaceAll("\\", "/");
    if (shouldSkipPackPath(relPath, skipRelPrefixes)) continue;
    if (dirEntry.isDirectory) {
      if (skipDirNames.has(dirEntry.name)) continue;
      await walkFiles(rootDir, fullPath, skipRelPrefixes, skipDirNames, out);
    } else if (dirEntry.isFile) {
      const info = await Deno.stat(fullPath);
      const data = await Deno.readFile(fullPath);
      out.set(relPath, {
        path: relPath,
        data,
        mode: info.mode ? info.mode & 0o777 : 0o644,
        mtime: info.mtime ? Math.floor(info.mtime.getTime() / 1000) : undefined,
      });
    }
  }
}

/** Packed `.tar.gz` bundle bytes, SHA-256 digest, and relative file paths. */
export interface PackedTarGz {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly sha256: string;
  readonly files: string[];
}

async function finalizeTarGz(collected: ReadonlyMap<string, TarEntry>): Promise<PackedTarGz> {
  const entryList = [...collected.values()];
  const bytes = await gzipCompress(createUstarTar(entryList));
  const sha256 = await sha256HexBytes(bytes);
  return { bytes, sha256, files: entryList.map((e) => e.path).sort() };
}

/**
 * Pack a built Denext project into a POSIX ustar `.tar.gz` deployment bundle.
 * Packs `.denext/` (excluding `.denext/deploy`), `deno.json`/`deno.jsonc`, `denext.config.*`,
 * `public/`, `package.json` if present, and `deploy-manifest.json` (or custom `entries`).
 */
export async function packDeployTarGz(
  projectDir: string,
  entries: readonly string[] = DEFAULT_DEPLOY_ENTRIES,
): Promise<PackedTarGz> {
  const collected = new Map<string, TarEntry>();
  const skipPrefixes = [".denext/deploy", ".denext/locks"];
  const emptySkip = new Set<string>();

  for (const rel of entries) {
    const full = join(projectDir, rel);
    let stat: Deno.FileInfo;
    try {
      stat = await Deno.stat(full);
    } catch {
      continue;
    }
    if (stat.isDirectory) {
      await walkFiles(projectDir, full, skipPrefixes, emptySkip, collected);
    } else if (stat.isFile) {
      const normRel = rel.replaceAll("\\", "/").replace(/^\/+/, "");
      collected.set(normRel, {
        path: normRel,
        data: await Deno.readFile(full),
        mode: stat.mode ? stat.mode & 0o777 : 0o644,
        mtime: stat.mtime ? Math.floor(stat.mtime.getTime() / 1000) : undefined,
      });
    }
  }

  // Also place `.denext/deploy-manifest.json` at root `deploy-manifest.json` if not already present.
  const nestedManifest = collected.get(".denext/deploy-manifest.json");
  if (nestedManifest && !collected.has("deploy-manifest.json")) {
    collected.set("deploy-manifest.json", { ...nestedManifest, path: "deploy-manifest.json" });
  }
  return await finalizeTarGz(collected);
}

/** Pack project source files (excluding build outputs and `.git`) into a `.tar.gz` for cloud builds. */
export async function packSourceTarGz(projectDir: string): Promise<PackedTarGz> {
  const collected = new Map<string, TarEntry>();
  await walkFiles(projectDir, projectDir, [], SOURCE_SKIP_DIRS, collected);
  return await finalizeTarGz(collected);
}

// -----------------------------------------------------------------------------
// SSE log stream parser & DenextCloudClient
// -----------------------------------------------------------------------------

async function consumeJsonLogs(
  response: Response,
  onLine: (line: string) => void,
): Promise<SseLogResult> {
  const body = await response.json() as { status?: string; logs?: string };
  const lines = body.logs ? body.logs.replace(/\r?\n/g, "\n").split("\n") : [];
  for (const line of lines) onLine(line);
  return { status: body.status ?? "unknown", lines };
}

function parseSseEventBlock(
  block: string,
): { readonly event: string; readonly payload: string } | null {
  let event = "message";
  const dataParts: string[] = [];
  for (const rawLine of block.split("\n")) {
    if (rawLine.startsWith("event:")) event = rawLine.slice(6).trim();
    else if (rawLine.startsWith("data:")) dataParts.push(rawLine.slice(5).trim());
  }
  return dataParts.length === 0 ? null : { event, payload: dataParts.join("\n") };
}

function applySseBlock(
  block: string,
  lines: string[],
  onLine: (line: string) => void,
  currentStatus: string,
): string {
  const parsedBlock = parseSseEventBlock(block);
  if (!parsedBlock) return currentStatus;
  try {
    const parsed = JSON.parse(parsedBlock.payload) as { line?: string; status?: string };
    if (parsedBlock.event === "log" && typeof parsed.line === "string") {
      lines.push(parsed.line);
      onLine(parsed.line);
    } else if (parsedBlock.event === "done" && typeof parsed.status === "string") {
      return parsed.status;
    }
  } catch {
    lines.push(parsedBlock.payload);
    onLine(parsedBlock.payload);
  }
  return currentStatus;
}

async function consumeSseLogs(
  response: Response,
  onLine: (line: string) => void,
): Promise<SseLogResult> {
  if ((response.headers.get("content-type") ?? "").includes("application/json")) {
    return await consumeJsonLogs(response, onLine);
  }
  const lines: string[] = [];
  let status = "unknown";
  const reader = response.body?.getReader();
  if (!reader) return { status, lines };

  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += TEXT_DECODER.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    for (let sep = buffer.indexOf("\n\n"); sep >= 0; sep = buffer.indexOf("\n\n")) {
      const block = buffer.slice(0, sep).trim();
      buffer = buffer.slice(sep + 2);
      if (block) status = applySseBlock(block, lines, onLine, status);
    }
  }
  const tail = (buffer + TEXT_DECODER.decode()).trim();
  if (tail) status = applySseBlock(tail, lines, onLine, status);
  return { status, lines };
}

async function toCloudError(res: Response): Promise<DenextCloudError> {
  let code = `http_${res.status}`;
  let message = `Denext Cloud API error (${res.status})`;
  let details: unknown;
  try {
    const parsed = await res.json() as {
      error?: { code?: string; message?: string; details?: unknown };
    };
    if (parsed.error?.code) code = parsed.error.code;
    if (parsed.error?.message) message = parsed.error.message;
    details = parsed.error?.details;
  } catch { /* non-JSON error body */ }
  return new DenextCloudError(res.status, code, message, details);
}

interface RequestOptions {
  readonly body?: unknown;
  readonly rawBody?: Uint8Array;
  readonly headers?: Record<string, string>;
  readonly auth?: boolean;
}

function encodeRequestBody(
  headers: Headers,
  opts: RequestOptions,
): BodyInit | undefined {
  if (opts.rawBody !== undefined) {
    const copy = new Uint8Array(new ArrayBuffer(opts.rawBody.byteLength));
    copy.set(opts.rawBody);
    return copy;
  }
  if (opts.body !== undefined) {
    headers.set("Content-Type", "application/json");
    return JSON.stringify(opts.body);
  }
  return undefined;
}

/** Options for {@linkcode DenextCloudClient}. */
export interface DenextCloudClientOptions {
  readonly apiUrl?: string;
  readonly token?: string | null;
  readonly fetchFn?: typeof fetch;
}

/** Typed HTTP & SSE client for the Denext Cloud control-plane API (`/v1/...`). */
export class DenextCloudClient {
  readonly apiUrl: string;
  readonly #token: string | null;
  readonly #fetch: typeof fetch;

  constructor(options: DenextCloudClientOptions = {}) {
    this.apiUrl = normalizeApiUrl(options.apiUrl);
    this.#token = options.token?.trim() || null;
    this.#fetch = options.fetchFn ?? fetch;
  }

  async #fetchRaw(method: string, path: string, opts: RequestOptions = {}): Promise<Response> {
    const headers = new Headers(opts.headers);
    if (opts.auth !== false) {
      if (!this.#token) {
        throw new DenextCloudError(
          401,
          "unauthorized",
          "Not logged in to Denext Cloud — run `denext login` (or set DENEXT_CLOUD_TOKEN)",
        );
      }
      headers.set("Authorization", `Bearer ${this.#token}`);
    }
    const body = encodeRequestBody(headers, opts);
    const res = await this.#fetch(`${this.apiUrl}${path}`, { method, headers, body });
    if (!res.ok) throw await toCloudError(res);
    return res;
  }

  async #json<T>(
    method: string,
    path: string,
    opts?: {
      readonly body?: unknown;
      readonly rawBody?: Uint8Array;
      readonly headers?: Record<string, string>;
      readonly auth?: boolean;
    },
  ): Promise<T> {
    const res = await this.#fetchRaw(method, path, opts);
    return await res.json() as T;
  }

  /** Start an RFC 8628 CLI device-code login flow. */
  startDeviceAuth(): Promise<DeviceStartResponse> {
    return this.#json<DeviceStartResponse>("POST", "/v1/auth/device/start", { auth: false });
  }

  /** Poll an active CLI device-code login flow. */
  pollDeviceAuth(deviceCode: string): Promise<DevicePollResponse> {
    return this.#json<DevicePollResponse>("POST", "/v1/auth/device/poll", {
      auth: false,
      body: { deviceCode },
    });
  }

  /** Return the authenticated user, org, plan, and quota limits. */
  async whoami(): Promise<UserSummary> {
    const res = await this.#json<{ user: UserSummary }>("GET", "/v1/whoami");
    return res.user;
  }

  /** Notify the control plane of logout (best-effort). */
  async logout(): Promise<void> {
    await this.#json<{ ok: boolean }>("POST", "/v1/auth/logout", { auth: false });
  }

  /** List all projects in the authenticated workspace. */
  async listProjects(): Promise<ProjectRecord[]> {
    const res = await this.#json<{ projects: ProjectRecord[] }>("GET", "/v1/projects");
    return res.projects;
  }

  /** Fetch a project by slug, or `null` when it does not exist. */
  async getProject(slug: string): Promise<ProjectRecord | null> {
    try {
      const res = await this.#json<{ project: ProjectRecord }>(
        "GET",
        `/v1/projects/${encodeURIComponent(slug)}`,
      );
      return res.project;
    } catch (err) {
      if (err instanceof DenextCloudError && err.status === 404) return null;
      throw err;
    }
  }

  /** Create a new project on Denext Cloud. */
  async createProject(input: {
    readonly slug: string;
    readonly name?: string;
    readonly region?: string;
    readonly runtimeVersion?: string;
  }): Promise<ProjectRecord> {
    const res = await this.#json<{ project: ProjectRecord }>("POST", "/v1/projects", {
      body: input,
    });
    return res.project;
  }

  /** Fetch an existing project by slug or create it when absent. */
  async ensureProject(input: {
    readonly slug: string;
    readonly name?: string;
    readonly region?: string;
    readonly runtimeVersion?: string;
  }): Promise<{ readonly project: ProjectRecord; readonly created: boolean }> {
    const existing = await this.getProject(input.slug);
    if (existing) return { project: existing, created: false };
    return { project: await this.createProject(input), created: true };
  }

  /** List deployments for a project (newest first). */
  async listDeployments(slug: string): Promise<DeploymentRecord[]> {
    const res = await this.#json<{ deployments: DeploymentRecord[] }>(
      "GET",
      `/v1/projects/${encodeURIComponent(slug)}/deployments`,
    );
    return res.deployments;
  }

  /** Upload a `.tar.gz` deployment bundle and trigger deployment. */
  async createDeployment(
    slug: string,
    bundle: Uint8Array,
    meta: DeployBundleMeta,
  ): Promise<DeploymentRecord> {
    const metaB64 = encodeBase64(TEXT_ENCODER.encode(JSON.stringify(meta)));
    const res = await this.#json<{ deployment: DeploymentRecord }>(
      "POST",
      `/v1/projects/${encodeURIComponent(slug)}/deployments`,
      {
        rawBody: bundle,
        headers: {
          "Content-Type": "application/gzip",
          "x-denext-deploy-meta": metaB64,
        },
      },
    );
    return res.deployment;
  }

  /** Stream deployment logs over SSE (`GET /v1/deployments/:id/logs`). */
  async streamDeploymentLogs(
    deploymentId: string,
    onLine: (line: string) => void,
  ): Promise<SseLogResult> {
    const res = await this.#fetchRaw(
      "GET",
      `/v1/deployments/${encodeURIComponent(deploymentId)}/logs`,
      { headers: { Accept: "text/event-stream" } },
    );
    return await consumeSseLogs(res, onLine);
  }

  /** List encrypted environment variable keys for a project. */
  async listEnv(slug: string): Promise<EnvVarMetadata[]> {
    const res = await this.#json<{ env: EnvVarMetadata[] }>(
      "GET",
      `/v1/projects/${encodeURIComponent(slug)}/env`,
    );
    return res.env;
  }

  /** Create or update an encrypted environment variable for a project. */
  setEnv(slug: string, key: string, value: string): Promise<EnvVarMetadata> {
    return this.#json<EnvVarMetadata>(
      "PUT",
      `/v1/projects/${encodeURIComponent(slug)}/env/${encodeURIComponent(key)}`,
      { body: { value } },
    );
  }

  /** Remove an encrypted environment variable from a project. */
  async deleteEnv(slug: string, key: string): Promise<void> {
    await this.#json<{ ok: boolean }>(
      "DELETE",
      `/v1/projects/${encodeURIComponent(slug)}/env/${encodeURIComponent(key)}`,
    );
  }

  /** List custom domains for a project. */
  async listDomains(slug: string): Promise<DomainRecord[]> {
    const res = await this.#json<{ domains: DomainRecord[] }>(
      "GET",
      `/v1/projects/${encodeURIComponent(slug)}/domains`,
    );
    return res.domains;
  }

  /** Register a custom domain for a project. */
  async addDomain(slug: string, hostname: string): Promise<DomainRecord> {
    const res = await this.#json<{ domain: DomainRecord }>(
      "POST",
      `/v1/projects/${encodeURIComponent(slug)}/domains`,
      { body: { hostname } },
    );
    return res.domain;
  }

  /** Verify DNS TXT ownership for a custom domain. */
  async verifyDomain(slug: string, hostname: string): Promise<DomainRecord> {
    const res = await this.#json<{ domain: DomainRecord; verified: boolean }>(
      "POST",
      `/v1/projects/${encodeURIComponent(slug)}/domains/${encodeURIComponent(hostname)}/verify`,
    );
    return res.domain;
  }

  /** Remove a custom domain from a project. */
  async removeDomain(slug: string, hostname: string): Promise<void> {
    await this.#json<{ ok: boolean }>(
      "DELETE",
      `/v1/projects/${encodeURIComponent(slug)}/domains/${encodeURIComponent(hostname)}`,
    );
  }

  /** Create a managed database snapshot for an app. */
  async createDbSnapshot(slug: string, label?: string): Promise<DbSnapshotRecord> {
    const res = await this.#json<{ snapshot: DbSnapshotRecord }>(
      "POST",
      `/v1/apps/${encodeURIComponent(slug)}/db/snapshot`,
      { body: label ? { label } : {} },
    );
    return res.snapshot;
  }

  /** List managed database snapshots for an app. */
  async listDbSnapshots(slug: string): Promise<DbSnapshotRecord[]> {
    const res = await this.#json<{ snapshots: DbSnapshotRecord[] }>(
      "GET",
      `/v1/apps/${encodeURIComponent(slug)}/db/snapshots`,
    );
    return res.snapshots;
  }

  /** Restore a managed database from a snapshot or point-in-time timestamp. */
  restoreDb(
    slug: string,
    input: { readonly snapshotId?: string; readonly r2Key?: string; readonly timestamp?: string },
  ): Promise<DbRestoreResult> {
    return this.#json<DbRestoreResult>(
      "POST",
      `/v1/apps/${encodeURIComponent(slug)}/db/restore`,
      { body: input },
    );
  }

  /** Trigger a remote Denext Cloud build for a platform target. */
  async createBuild(
    slug: string,
    input: { readonly target: CloudBuildTarget; readonly bundleSha256?: string },
  ): Promise<CloudBuildRecord> {
    const res = await this.#json<{ build: CloudBuildRecord }>(
      "POST",
      `/v1/projects/${encodeURIComponent(slug)}/builds`,
      { body: input },
    );
    return res.build;
  }

  /** Stream remote cloud build logs over SSE (`GET /v1/builds/:id/logs`). */
  async streamBuildLogs(
    buildId: string,
    onLine: (line: string) => void,
  ): Promise<SseLogResult> {
    const res = await this.#fetchRaw(
      "GET",
      `/v1/builds/${encodeURIComponent(buildId)}/logs`,
      { headers: { Accept: "text/event-stream" } },
    );
    return await consumeSseLogs(res, onLine);
  }

  /** Publish a signed OTA release manifest to Denext Cloud. */
  async publishOta(
    slug: string,
    input: {
      readonly channel?: string;
      readonly version: string;
      readonly runtimeVersion?: string;
      readonly manifestSha256: string;
      readonly r2Prefix?: string;
      readonly signature?: string;
    },
  ): Promise<OtaReleaseRecord> {
    const res = await this.#json<{ release: OtaReleaseRecord }>(
      "POST",
      `/v1/projects/${encodeURIComponent(slug)}/ota/publish`,
      { body: input },
    );
    return res.release;
  }
}
