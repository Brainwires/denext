// The `generic-host` deploy preset: a VPS or bare-metal host. It writes a systemd unit that runs
// the production server (the `build --compile` executable when the build made one, else the
// least-privilege `start` command on denext's Deno toolchain) with the sandboxing systemd offers,
// a `build.sh` that builds a release on the host (dependencies and the toolchain into a `DENO_DIR`
// inside the app directory, so the sandboxed unit resolves nothing at start), an nginx and a Caddy
// reverse-proxy snippet (TLS, the connection ceiling, long cache on content-hashed files), and an
// `env.example` listing the variables the app reads — under `.denext/deploy/generic-host/`, for
// you to copy onto the host. There is no `denext deploy` step: how files reach a host is yours.

import { basename } from "@std/path";
import type { DeployAdapter, DeployContext } from "../adapter.ts";
import type { DeployManifest } from "../manifest.ts";
import { appName, header } from "./shared.ts";
import { splitNetFlag } from "../../build/net-permissions.ts";
import {
  LIMITS_APPLIED_ENV,
  pinnedLimitFlags,
  withLimitFlags,
} from "../../build/resource-limits.ts";
import { drainMsOf, runtimeSplitWarning, stopTimeoutSec } from "./shared.ts";
import {
  projectUnstableNet,
  tlsEnvNames,
  tlsUnstableNetWarnings,
} from "../../build/start-tls-deploy.ts";

/** Options for {@linkcode genericHost}. */
export interface GenericHostPresetOptions {
  /** The service's name (default: the project directory's name). */
  name?: string;
  /** Where the app lives on the host (default `/srv/<name>`). */
  directory?: string;
  /** The user the service runs as (default: the service's name). */
  user?: string;
  /**
   * The port the server listens on behind the proxy (default 3000). With `start.tls` the server
   * serves HTTPS itself on every interface, with no proxy: default 443 (the unit grants
   * `CAP_NET_BIND_SERVICE` for a port below 1024).
   */
  port?: number;
  /**
   * The public domain the proxy serves. Default: `denext deploy prepare --domain <host>`, else the
   * host of `DENEXT_CANONICAL_ORIGIN` in the environment `prepare` runs in. With none, nothing
   * names a domain: the unit reads `DENEXT_CANONICAL_ORIGIN` from its env file, nginx answers any
   * host name, Caddy serves plain HTTP on `:80`, and `prepare` warns.
   */
  domain?: string;
  /**
   * The Deno the unit runs the server on (default `<directory>/.deno/bin/deno`: denext's Deno
   * toolchain, which `build.sh` links there); unused with a compiled build.
   */
  deno?: string;
  /** Concurrent connections per client address the proxy allows (default 100). */
  maxConnections?: number;
  /**
   * The shutdown drain (ms; `0` waits for every request). Default: `DENEXT_SHUTDOWN_DRAIN_MS` in
   * the environment `prepare` runs in, else 10 s. The unit sets it and gives systemd's
   * `TimeoutStopSec` the drain plus 20 s, so a stop never kills the server mid-drain.
   */
  drainMs?: number;
}

/** The options with every default filled in (`domain` stays `null` when nothing names one). */
type Resolved = Required<Omit<GenericHostPresetOptions, "domain">> & { domain: string | null };

/** An absolute path a unit file and a shell take as one word. */
const SAFE_PATH = /^\/[A-Za-z0-9._@+\/-]*$/;
/** A host name (or `*.` wildcard) nginx's `server_name` and a Caddy site address take as is. */
const SAFE_DOMAIN =
  /^(?:\*\.)?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
/** A POSIX user name. */
const SAFE_USER = /^[a-z_][a-z0-9_-]{0,31}$/;

const safePath = (v: unknown) =>
  typeof v === "string" && SAFE_PATH.test(v) && !v.split("/").includes("..");
const PATH_RULE = "an absolute path of letters, digits and ._@+-/";

/** Each option's check and what it must be. */
const OPTION_RULES: ReadonlyArray<readonly [keyof Resolved, (v: unknown) => boolean, string]> = [
  ["directory", safePath, PATH_RULE],
  ["deno", safePath, PATH_RULE],
  ["user", (v) => typeof v === "string" && SAFE_USER.test(v), "a user name"],
  ["domain", (v) => v === null || (typeof v === "string" && SAFE_DOMAIN.test(v)), "a host name"],
  [
    "port",
    (v) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535,
    "a TCP port",
  ],
  ["maxConnections", (v) => Number.isInteger(v) && (v as number) >= 1, "a positive whole number"],
  ["drainMs", (v) => Number.isInteger(v) && (v as number) >= 0, "a whole number of ms"],
];

/**
 * The options as they go into the generated files: each is checked, so a value can't end its line
 * or its directive (a newline in `domain`, a `;` in `directory`) and add another.
 */
function checkOptions(o: Resolved): Resolved {
  for (const [key, ok, what] of OPTION_RULES) {
    if (!ok(o[key])) {
      throw new Error(
        `denext: deploy (generic-host) option ${key} ${JSON.stringify(o[key])} is not ${what}`,
      );
    }
  }
  return o;
}

/** The host of `DENEXT_CANONICAL_ORIGIN` in `prepare`'s environment, or `null`. */
function domainFromEnv(env: (name: string) => string | undefined): string | null {
  const origin = env("DENEXT_CANONICAL_ORIGIN");
  if (!origin) return null;
  try {
    return new URL(origin).hostname || null;
  } catch {
    return null;
  }
}

/** Fill in the defaults, then check every value. */
function resolveOptions(options: GenericHostPresetOptions, ctx: DeployContext): Resolved {
  const name = appName(options.name, ctx.projectDir);
  const directory = options.directory ?? `/srv/${name}`;
  return checkOptions({
    name,
    directory,
    user: options.user ?? name,
    port: options.port ?? (ctx.manifest.server.tls ? 443 : 3000),
    domain: options.domain ?? domainFromEnv(ctx.env),
    deno: options.deno ?? `${directory}/${TOOLCHAIN_LINK}`,
    maxConnections: options.maxConnections ?? 100,
    drainMs: drainMsOf(ctx.manifest, ctx.env, options.drainMs),
  });
}

/** `DENO_DIR` on the host, relative to the app directory: the build's caches, read at start. */
const DENO_DIR = ".deno";
/** Where `build.sh` links denext's Deno toolchain, relative to the app directory. */
const TOOLCHAIN_LINK = `${DENO_DIR}/bin/deno`;

/** The denext CLI module the start command runs (the version the build used). */
function cliModule(manifest: DeployManifest): string {
  return manifest.server.command.find((w) =>
    /^(?:jsr:|npm:|https?:\/\/)\S*denext\S*\/cli(?:\.ts)?$/.test(w)
  ) ??
    `jsr:@denext/denext@^${manifest.denext}/cli`;
}

/**
 * The `ExecStart` command line. The server listens on loopback only: the unit trusts the proxy's
 * forwarded headers (`DENEXT_TRUST_PROXY=1`), which is safe only while no client reaches the
 * server without passing the proxy.
 */
function execStart(manifest: DeployManifest, o: Resolved): string {
  // With start.tls there is no proxy: the server binds every interface (start's default).
  const loopback = manifest.server.tls ? [] : ["--host", "127.0.0.1"];
  if (manifest.compile) {
    return [`${o.directory}/${basename(manifest.compile.output)}`, ...loopback].join(" ");
  }
  const [first, ...words] = manifest.server.command;
  const binds = words.some((w) => /^--(host|hostname)(=|$)/.test(w));
  const rest = first === "deno" && o.deno === `${o.directory}/${TOOLCHAIN_LINK}`
    ? withLimits(toolchainNet(words, manifest, binds ? null : o.port), manifest)
    : words;
  return [first === "deno" ? o.deno : first, ...rest, ...(binds ? [] : loopback)].join(" ");
}

/**
 * The server's resource limits (`server.limits`, on the pinned toolchain) after `run` in the start
 * command's words (`deno` dropped); the words as they are when there are none or it is no
 * `deno run` command.
 */
function withLimits(words: readonly string[], manifest: DeployManifest): readonly string[] {
  const limits = unitLimits(manifest);
  return withLimitFlags(["deno", ...words], limits)?.slice(1) ?? words;
}

/** The limit flags the unit's `ExecStart` gets (none for a `--compile` executable: baked in). */
function unitLimits(manifest: DeployManifest): string[] {
  return manifest.compile ? [] : pinnedLimitFlags(manifest.server.limits ?? []);
}

/**
 * The start command's words on denext's Deno toolchain (`build.sh` links it): where it splits the
 * network grant by direction, the unscoped `--allow-net` becomes `--allow-net-connect` (the app's
 * `compile.permissions.netConnect`, else unscoped) and `--allow-net-listen` (its `netListen`, else
 * the unit's loopback port), so nothing else in the server can open a listener. A command that
 * binds a host of its own (`port` null) keeps listen unscoped unless `netListen` names one.
 */
function toolchainNet(
  words: readonly string[],
  manifest: DeployManifest,
  port: number | null,
): readonly string[] {
  const net = manifest.permissions.net;
  if (!net) return words;
  const scoped = (values: readonly string[]) => values.includes("*") ? undefined : values;
  const own = manifest.server.tls ? [`:${port}`, `[::]:${port}`] : [`127.0.0.1:${port}`];
  const listen = scoped(net.listen) ?? (port === null ? undefined : own);
  return splitNetFlag(words, listen, scoped(net.connect));
}

/**
 * The unit's idle-trim lines: `DENO_UNSTABLE_IDLE_TRIM=1` when the manifest asks for it
 * (`server.idleTrim`) and `ExecStart` runs on the toolchain `build.sh` links (a `--compile`
 * executable has it baked in; another `deno` may not be denext's runtime). Before the env file, which may set
 * `DENO_UNSTABLE_IDLE_TRIM=0` to turn it off.
 */
function idleTrimLines(manifest: DeployManifest, o: Resolved): string {
  if (!manifest.server.idleTrim || manifest.compile || !onToolchain(manifest, o)) return "";
  return `# Hand the memory a load burst leaves behind back to the OS once the server goes idle (a full
# GC, then malloc_trim). DENO_UNSTABLE_IDLE_TRIM=0 in the env file below turns it off.
Environment=DENO_UNSTABLE_IDLE_TRIM=1
`;
}

/** Whether `ExecStart` runs the start command's `deno` on the toolchain `build.sh` links. */
function onToolchain(manifest: DeployManifest, o: Resolved): boolean {
  return manifest.server.command[0] === "deno" && o.deno === `${o.directory}/${TOOLCHAIN_LINK}`;
}

/**
 * The unit's resource-limit lines: what `ExecStart` carries (`start.limits`), or why it carries
 * none, and `DENEXT_LIMITS_APPLIED`, which tells `denext start` the process runs under them.
 */
function limitLines(manifest: DeployManifest, o: Resolved): string {
  const limits = unitLimits(manifest);
  if (limits.length === 0) return "";
  const applied = onToolchain(manifest, o) &&
    withLimitFlags(manifest.server.command, limits) !== null;
  if (!applied) {
    return `# start.limits (${
      limits.join(" ")
    }) are not applied: ExecStart is no \`deno run\` on denext's Deno toolchain.
`;
  }
  return `# start.limits from denext.config, on ExecStart: each ends the server with its own exit code (heap
# 137, CPU time 152, wall clock 124), and Restart=always starts it again.
Environment="${LIMITS_APPLIED_ENV}=${limits.join(" ")}"
`;
}

/** The public origin: `https://<domain>`, with the port when the server serves TLS off 443. */
function publicOrigin(manifest: DeployManifest, o: Resolved): string {
  const port = manifest.server.tls && o.port !== 443 ? `:${o.port}` : "";
  return `https://${o.domain}${port}`;
}

/**
 * Behind a proxy: trust its forwarded headers. With `start.tls` the server faces clients itself:
 * trust none (a client's own X-Forwarded-For must not reach clientIp()), say where the
 * certificate files come from, and grant the bind of a port below 1024.
 */
function proxyOrTlsLines(manifest: DeployManifest, o: Resolved): string {
  const tls = manifest.server.tls;
  if (!tls) {
    return `# Behind nginx / Caddy every request comes from 127.0.0.1: trust the proxy's X-Forwarded-*
# headers so clientIp() and the per-address limits (rateLimit(), auth's per-IP budgets, Live's
# per-IP cap) see each client. Safe because the server listens on 127.0.0.1 only (ExecStart).
Environment=DENEXT_TRUST_PROXY=1
`;
  }
  if (tls.certificates.length === 0) {
    throw new Error(
      "denext: deploy (generic-host): start.tls has no certificates configured",
    );
  }
  const names = tlsEnvNames(tls);
  const bind = o.port < 1024
    ? `# Port ${o.port} is privileged: let the unprivileged service user bind it, and nothing more.
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
`
    : "";
  const key = tls.certificates[0].keyFileEnv;
  return `# start.tls: the server serves HTTPS itself on port ${o.port}, every interface, with no proxy in
# front, so it trusts no X-Forwarded-* header. The env file's variables name the PEM files:
#   ${names.join(" ")}
# and ${o.user} must be able to read them (ProtectHome hides /home). For a root-only key, let
# systemd hand it over instead: \`LoadCredential=key:/etc/ssl/private/site.pem\` and
# \`Environment=${key}=%d/key\` here, with that variable left out of the env file (whose values
# win over Environment=).
${bind}`;
}

/**
 * The systemd unit.
 *
 * @param manifest The deploy manifest.
 * @param o The resolved options.
 * @returns The unit file.
 */
function renderSystemdUnit(manifest: DeployManifest, o: Resolved): string {
  return `${header("generic-host", "#")}
#
# Install: copy to /etc/systemd/system/${o.name}.service, put the variables from env.example in
# /etc/${o.name}/env (mode 600), then \`systemctl daemon-reload && systemctl enable --now ${o.name}\`.
# Deploy: put the new release in ${o.directory}, run build.sh there as ${o.user} (unless it is a
# compiled build), then \`systemctl restart ${o.name}\` (SIGTERM drains in-flight requests).
# build.sh resolves every dependency and denext's Deno toolchain into DENO_DIR below, so the
# sandboxed server (ProtectHome, a read-only system) loads them without the network or a home.
[Unit]
Description=${o.name} (denext)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${o.user}
WorkingDirectory=${o.directory}
Environment=PORT=${o.port}
Environment=DENO_DIR=${o.directory}/${DENO_DIR}
${
    o.domain
      ? `Environment=DENEXT_CANONICAL_ORIGIN=${publicOrigin(manifest, o)}`
      : "# DENEXT_CANONICAL_ORIGIN (the public https:// origin) comes from the env file below."
  }
Environment=DENEXT_LOG=json
${proxyOrTlsLines(manifest, o)}${idleTrimLines(manifest, o)}${
    limitLines(manifest, o)
  }EnvironmentFile=-/etc/${o.name}/env
ExecStart=${execStart(manifest, o)}
Restart=always
RestartSec=2
KillSignal=SIGTERM
# The drain, and systemd's stop timeout above it (the drain plus 20 s for the services, the plugin
# teardowns and onShutdown). Change both with the preset's drainMs (or ${manifest.server.drain.env}
# when \`denext deploy prepare\` runs), not in the env file: systemd would still stop at the old time.
Environment=${manifest.server.drain.env}=${o.drainMs}
TimeoutStopSec=${stopTimeoutSec(o.drainMs) ?? "infinity"}
# Sandboxing: the server writes only its build directory (the durable cache, job history).
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${o.directory}/${manifest.server.buildDir}

[Install]
WantedBy=multi-user.target
`;
}

/**
 * `build.sh`: build a release on the host as the service user — the dependencies, the build and
 * denext's Deno toolchain (downloaded and SHA-256-verified by the CLI) all into the app's own
 * `DENO_DIR`, then the toolchain linked where the unit runs it.
 *
 * @param manifest The deploy manifest.
 * @param o The resolved options.
 * @returns The script.
 */
function renderBuildScript(manifest: DeployManifest, o: Resolved): string {
  return `#!/bin/sh
${header("generic-host", "#")}
#
# Build a release in ${o.directory} as the service user, then restart the unit:
#   sudo -u ${o.user} sh build.sh && sudo systemctl restart ${o.name}
# Needs a \`deno\` on PATH (any version: the build runs on denext's Deno toolchain).
set -eu
cd ${o.directory}
export DENO_DIR=${o.directory}/${DENO_DIR}
deno install
deno task build
# The server runs on the toolchain the build used (Deno.SQL / postgresClient() included).
mkdir -p "$DENO_DIR/bin"
ln -sf "$(deno run -A '${cliModule(manifest)}' runtime path)" "${o.directory}/${TOOLCHAIN_LINK}"
`;
}

/**
 * The nginx server block.
 *
 * @param manifest The deploy manifest.
 * @param o The resolved options.
 * @returns The snippet.
 */
function renderNginx(manifest: DeployManifest, o: Resolved): string {
  const zone = o.name.replaceAll("-", "_");
  return `${header("generic-host", "#")}
#
# Include in nginx's http block (e.g. /etc/nginx/conf.d/${o.name}.conf), then add TLS (certbot).
limit_conn_zone $binary_remote_addr zone=${zone}_conn:10m;

# WebSocket upgrades (Live) get "Connection: upgrade"; everything else keeps the upstream alive.
map $http_upgrade $${zone}_connection {
  default upgrade;
  "" "";
}

upstream ${zone} {
  server 127.0.0.1:${o.port};
  keepalive 32;
}

server {
  listen 80;
  ${
    o.domain
      ? `server_name ${o.domain};`
      : "# No domain was given: answer any host name.\n  server_name _;"
  }

  # The concurrency ceiling denext expects in front of it (https://denext.dev/docs/deploy).
  limit_conn ${zone}_conn ${o.maxConnections};
  client_max_body_size 10m;

  # Content-hashed files under ${manifest.basePath}/_denext/client/ already carry an immutable
  # Cache-Control from denext, so a CDN in front of this caches them for a year.
  location / {
    proxy_pass http://${zone};
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    # Overwrite, never append: the server trusts this header (DENEXT_TRUST_PROXY=1 in the
    # unit), so a client's own X-Forwarded-For must not reach it.
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    # Live (WebSocket) and streamed responses.
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $${zone}_connection;
    proxy_buffering off;
    proxy_read_timeout 1h;
  }
}
`;
}

/**
 * The Caddyfile.
 *
 * @param o The resolved options.
 * @returns The snippet.
 */
function renderCaddyfile(o: Resolved): string {
  return `${header("generic-host", "#")}
#
# Caddy terminates TLS for the domain itself; WebSockets and streaming pass through.
${o.domain ?? "# No domain was given: plain HTTP. Put your domain here for automatic TLS.\n:80"} {
  encode zstd gzip
  reverse_proxy 127.0.0.1:${o.port}
}
`;
}

/** A variable the app reads, as `env.example` lists it (a secret says how long it must be). */
function envLine(v: DeployManifest["env"][number]): string {
  const secret = /SECRET/.test(v.name)
    ? "\n# at least 32 random characters: `openssl rand -base64 32`"
    : "";
  return `# ${v.required ? "required" : "optional"}${v.public ? ", public" : ""} — ${
    v.sources.join(", ")
  }${secret}\n${v.name}=`;
}

/** `start.tls`'s variables, required, with what each names. */
function tlsEnvExample(manifest: DeployManifest, o: Resolved): string {
  const tls = manifest.server.tls;
  if (!tls) return "";
  return "\n" + tlsEnvNames(tls).map((name) => {
    const what = tls.certificates.some((c) => c.keyFileEnv === name)
      ? "private key"
      : "certificate (chain)";
    return `# required — start.tls: the path of the PEM ${what} file (readable by ${o.user})\n${name}=`;
  }).join("\n");
}

/** The server's own variables, the ones the unit does not set itself. */
function frameworkEnv(manifest: DeployManifest, o: Resolved): string {
  const origin = o.domain
    ? `# DENEXT_CANONICAL_ORIGIN=${publicOrigin(manifest, o)}  (set in the unit)`
    : "# required — the public origin (https://your-domain): Server Actions, auth callbacks and\n" +
      "# redirects are checked against it\nDENEXT_CANONICAL_ORIGIN=";
  return `# The server's own settings.
${origin}${tlsEnvExample(manifest, o)}
# The shutdown drain (${manifest.server.drain.env}) is set in the unit, with TimeoutStopSec above
# it: change it with the preset's drainMs and re-run \`denext deploy prepare\`, not here.`;
}

/**
 * `env.example`: the server's own settings, then every variable the app reads, required ones
 * first, values left empty.
 *
 * @param manifest The deploy manifest.
 * @param o The resolved options.
 * @returns The file.
 */
function renderEnvExample(manifest: DeployManifest, o: Resolved): string {
  const vars = [...manifest.env].sort((a, b) => Number(b.required) - Number(a.required));
  const app = vars.length
    ? `\n\n# The variables the app reads (from the deploy manifest).\n${
      vars.map(envLine).join("\n")
    }`
    : "";
  return `${header("generic-host", "#")}
#
# Copy to /etc/${o.name}/env (mode 600) and fill in.
${frameworkEnv(manifest, o)}${app}
`;
}

/** What `start.tls` changes on a generic host, and what it needs that the files can't give. */
async function tlsWarnings(ctx: DeployContext): Promise<void> {
  const { manifest } = ctx;
  ctx.warn(
    "generic-host: start.tls serves HTTPS from the server itself, so no nginx.conf or Caddyfile " +
      "is written (the unit binds every interface and trusts no proxy header)",
  );
  for (
    const w of tlsUnstableNetWarnings(
      manifest.server.tls,
      await projectUnstableNet(ctx.projectDir),
      "generic-host",
    )
  ) {
    // A compiled executable has --unstable-net baked in (build --compile).
    if (!manifest.compile) ctx.warn(w);
  }
  if (!manifest.compile && manifest.server.command.some((w) => w.startsWith("--allow-read="))) {
    ctx.warn(
      "generic-host: the start command scopes --allow-read; add the directories of the " +
        "start.tls certificate and key files to it, or the server can't read them",
    );
  }
}

/**
 * The generic-host preset: a systemd unit, nginx and Caddy snippets and an env example.
 *
 * @param options The host options.
 * @returns The adapter.
 */
export function genericHost(options: GenericHostPresetOptions = {}): DeployAdapter {
  return {
    name: "generic-host",
    prepare: async (ctx) => {
      const o = resolveOptions(options, ctx);
      if (!o.domain) {
        ctx.warn(
          ctx.manifest.server.tls
            ? "generic-host: no domain given (genericHost({ domain }), or `denext deploy prepare " +
              "--preset generic-host --domain <host>`): set DENEXT_CANONICAL_ORIGIN in the env file"
            : "generic-host: no domain given (genericHost({ domain }), or `denext deploy prepare " +
              "--preset generic-host --domain <host>`): set DENEXT_CANONICAL_ORIGIN in the env file, " +
              "and the domain in nginx.conf's server_name or the Caddyfile's site address",
        );
      }
      await ctx.writeFile(`${o.name}.service`, renderSystemdUnit(ctx.manifest, o));
      if (!ctx.manifest.compile) {
        await ctx.writeFile("build.sh", renderBuildScript(ctx.manifest, o));
        const split = runtimeSplitWarning(ctx.manifest, "generic-host", "the host's build.sh");
        if (split) ctx.warn(split);
      }
      if (ctx.manifest.server.tls) await tlsWarnings(ctx);
      else {
        await ctx.writeFile("nginx.conf", renderNginx(ctx.manifest, o));
        await ctx.writeFile("Caddyfile", renderCaddyfile(o));
      }
      await ctx.writeFile("env.example", renderEnvExample(ctx.manifest, o));
      if (ctx.manifest.schedules.length) {
        ctx.warn(
          "generic-host: the schedules run in the server process — run ONE instance, or move " +
            "them to systemd timers running `denext job <name>`",
        );
      }
    },
  };
}
