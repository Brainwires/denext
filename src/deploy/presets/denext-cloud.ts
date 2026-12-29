// The first-party `denext-cloud` deploy preset: deploys directly to Denext Cloud
// (`cloud.denext.dev`, `*.denext.app`). `prepare` writes `.denext/deploy/denext-cloud/cloud-manifest.json`;
// `deploy` packs the project into a `.tar.gz` bundle, ensures the project exists, uploads it to
// `POST /v1/projects/:slug/deployments`, streams live deployment logs over SSE, and prints the
// live `https://<hostname>` URL.

import type { DeployAdapter, DeployContext } from "../adapter.ts";
import {
  DenextCloudClient,
  type DeploymentKind,
  packDeployTarGz,
  resolveCloudAuth,
} from "../cloud-client.ts";
import { appName, requiredSecrets } from "./shared.ts";

/** Options for {@linkcode denextCloud}. */
export interface DenextCloudPresetOptions {
  /** The Denext Cloud app slug (becomes `<slug>.denext.app`; default: project directory name). */
  readonly app?: string;
  /** Target region (`"us-east"` or `"eu-central"`). */
  readonly region?: string;
  /** Deploy as a branch preview (`<slug>-<branch>.denext.app`) instead of production. */
  readonly preview?: boolean;
  /** Branch name recorded on the deployment (used for preview hostnames). */
  readonly branch?: string;
  /** Override the Denext Cloud API origin (default: `https://cloud.denext.dev`). */
  readonly apiUrl?: string;
  /** Custom `fetch` implementation (for tests). */
  readonly fetchFn?: typeof fetch;
}

/** Shape of `.denext/deploy/denext-cloud/cloud-manifest.json`. */
export interface DenextCloudManifest {
  /** Manifest schema version. */
  readonly schema: 1;
  /** The Denext Cloud app slug (`<slug>.denext.app`). */
  readonly slug: string;
  /** Pinned Denext runtime version used by the deployment. */
  readonly runtimeVersion: string;
  /** Target region when explicitly specified. */
  readonly region?: string;
  /** Deployment target kind (`"production"` or `"preview"`). */
  readonly kind: "production" | "preview";
  /** Branch name associated with the deployment, or `null`. */
  readonly branch: string | null;
  /** Command used to boot the production server. */
  readonly startCommand: readonly string[];
  /** HTTP health-check endpoint path. */
  readonly healthPath: string;
  /** Summary of the underlying deploy manifest. */
  readonly manifest: {
    /** Denext framework version. */
    readonly denext: string;
    /** App mode (`"app"`, `"spa"`, or `"pages"`). */
    readonly mode: string;
    /** Total route count. */
    readonly routes: number;
    /** Static asset group count. */
    readonly assets: number;
    /** Background job count. */
    readonly jobs: number;
    /** Scheduled job count. */
    readonly schedules: number;
    /** Supervised service count. */
    readonly services: number;
    /** Names of required non-public secrets. */
    readonly requiredSecrets: readonly string[];
  };
}

function resolveRuntimeVersion(ctx: DeployContext): string {
  return ctx.manifest.runtime?.version ?? ctx.manifest.denext;
}

function buildCloudManifest(
  ctx: DeployContext,
  options: DenextCloudPresetOptions,
): DenextCloudManifest {
  const slug = appName(options.app, ctx.projectDir);
  const kind: DeploymentKind = options.preview ? "preview" : "production";
  const branch = options.branch?.trim() || (options.preview ? "preview" : null);
  return {
    schema: 1,
    slug,
    runtimeVersion: resolveRuntimeVersion(ctx),
    ...(options.region ? { region: options.region } : {}),
    kind,
    branch,
    startCommand: [...ctx.manifest.server.command],
    healthPath: ctx.manifest.server.healthPath,
    manifest: {
      denext: ctx.manifest.denext,
      mode: ctx.manifest.mode,
      routes: ctx.manifest.routes.length,
      assets: ctx.manifest.assets.length,
      jobs: ctx.manifest.jobs.length,
      schedules: ctx.manifest.schedules.length,
      services: ctx.manifest.services.length,
      requiredSecrets: requiredSecrets(ctx.manifest),
    },
  };
}

async function uploadAndStream(
  ctx: DeployContext,
  client: DenextCloudClient,
  input: {
    readonly slug: string;
    readonly kind: DeploymentKind;
    readonly branch?: string;
    readonly region?: string;
    readonly runtimeVersion: string;
    readonly apiUrl: string;
  },
): Promise<void> {
  const bundle = await packDeployTarGz(ctx.projectDir);
  ctx.log(
    `packed ${bundle.files.length} file(s) (${
      (bundle.bytes.byteLength / 1024).toFixed(1)
    } KiB) for ${input.slug}`,
  );
  const { created } = await client.ensureProject({
    slug: input.slug,
    name: input.slug,
    ...(input.region ? { region: input.region } : {}),
    runtimeVersion: input.runtimeVersion,
  });
  if (created) ctx.log(`created Denext Cloud project "${input.slug}"`);

  ctx.log(`uploading ${input.kind} bundle to ${input.apiUrl}...`);
  const deployment = await client.createDeployment(input.slug, bundle.bytes, {
    kind: input.kind,
    ...(input.branch ? { branch: input.branch } : {}),
    runtimeVersion: input.runtimeVersion,
    startCommand: ctx.manifest.server.command,
    healthPath: ctx.manifest.server.healthPath,
  });

  const streamed = await client.streamDeploymentLogs(deployment.id, (line) => ctx.log(line));
  if (deployment.status === "failed" || streamed.status === "failed") {
    const reason = deployment.errorMessage ? `: ${deployment.errorMessage}` : "";
    throw new Error(`denext: Denext Cloud deployment ${deployment.id} failed${reason}`);
  }
  ctx.log(`live: https://${deployment.hostname}`);
}

async function deployToDenextCloud(
  ctx: DeployContext,
  options: DenextCloudPresetOptions,
): Promise<void> {
  const slug = appName(options.app, ctx.projectDir);
  const kind: DeploymentKind = options.preview ? "preview" : "production";
  const branch = options.branch?.trim() || (options.preview ? "preview" : undefined);
  const auth = await resolveCloudAuth({ apiUrl: options.apiUrl, env: ctx.env });
  if (!auth.token) {
    throw new Error(
      "denext: not logged in to Denext Cloud — run `denext login` (or set DENEXT_CLOUD_TOKEN)",
    );
  }
  if (ctx.dryRun) {
    ctx.log(`would deploy ${slug} (${kind}) to ${auth.apiUrl}`);
    return;
  }
  const client = new DenextCloudClient({
    apiUrl: auth.apiUrl,
    token: auth.token,
    fetchFn: options.fetchFn,
  });
  await uploadAndStream(ctx, client, {
    slug,
    kind,
    branch,
    region: options.region,
    runtimeVersion: resolveRuntimeVersion(ctx),
    apiUrl: auth.apiUrl,
  });
}

/**
 * The first-party Denext Cloud preset (`cloud.denext.dev`, `*.denext.app`).
 *
 * @param options The Denext Cloud options.
 * @returns The adapter.
 */
export function denextCloud(options: DenextCloudPresetOptions = {}): DeployAdapter {
  return {
    name: "denext-cloud",
    prepare: async (ctx) => {
      const doc = buildCloudManifest(ctx, options);
      await ctx.writeFile("cloud-manifest.json", JSON.stringify(doc, null, 2) + "\n");
      if (ctx.manifest.server.tls) {
        ctx.warn(
          "denext-cloud: Denext Cloud terminates TLS at the edge; leave start.tls out of the config",
        );
      }
    },
    deploy: (ctx) => deployToDenextCloud(ctx, options),
  };
}
