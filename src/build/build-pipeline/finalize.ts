// Production build, stage 4: public-env tree-shaking, self-hosted fonts, the build
// manifest, precompression, the atomic client swap, typed modules, and the size summary.

import type { ServerCopiesManifest } from "../server-copies.ts";
import { buildServerCopies } from "../server-copies-build.ts";
import { walk } from "@std/fs";
import { join } from "@std/path";
import { resetFonts } from "../../compat/next/font/registry.ts";
import { extractPublicEnvRefs } from "../../runtime/public-env.ts";
import { defaultLoader } from "../../server/mod.ts";
import { generateServerActionsKey } from "../../server/action-bound.ts";
import { actionIdSecretDigest, actionIdSecretEnvValue } from "../../server/action-ids.ts";
import type { ModuleLoader } from "../../server/types.ts";
import { type BundleChunk, bundleSummaryLines } from "../bundle-report.ts";
import { emitTypedModules } from "../emit-typed-modules.ts";
import {
  compatModuleMapFromManifest,
  createNextCompatServerLoader,
} from "../next-compat-loader.ts";
import { serializeBoundary } from "../module-graph.ts";
import { collectPageFontEntries } from "../pipeline-shared.ts";
import { precompressDir } from "../precompress.ts";
import { FONTS_PUBLIC_PREFIX, selfHostFonts } from "../self-host-fonts.ts";
import { PARTYTOWN_BUILD_DIR, preparePartytown } from "../partytown.ts";
import { stashSourceMapsIfHidden } from "../hidden-sourcemaps.ts";
import { type BuildContext, log, timed } from "./context.ts";

/**
 * Public-env tree-shaking: scan the built client bundles for the
 * `NEXT_PUBLIC_`/`DENEXT_PUBLIC_` vars they actually reference, so the page ships ONLY
 * those in its public-env island (not every prefixed var). A key accessed only via a
 * computed expression isn't seen here — force-include it via the `publicEnv` allowlist.
 */
async function collectPublicEnvKeys(clientDir: string): Promise<string[]> {
  const keys = new Set<string>();
  for await (const entry of walk(clientDir, { exts: [".js"] })) {
    for (const k of extractPublicEnvRefs(await Deno.readTextFile(entry.path))) keys.add(k);
  }
  return [...keys].sort();
}

/**
 * Self-host `next/font/google` fonts (Next parity): execute each page + layout module so
 * its top-level `googleFont()` declarations register, discover the Google stylesheet
 * URLs, and download them locally so the browser never requests fonts from Google. A
 * module that can't load at build (needs a request context, etc.) is skipped — its
 * fonts fall back to a runtime <link>, as does a font that can't be fetched (offline
 * build). Emitted into the staged client dir so the atomic swap brings the files in.
 */
async function selfHostPageFonts(ctx: BuildContext): Promise<Record<string, string>> {
  const fontEntries = await collectPageFontEntries(ctx.manifest.pages, fontModuleLoader(ctx));
  const fontManifest = fontEntries.length > 0
    ? await selfHostFonts(fontEntries, join(ctx.clientDir, "_fonts"), FONTS_PUBLIC_PREFIX)
    : {};
  resetFonts();
  return fontManifest;
}

/**
 * The loader that executes page/layout modules for font collection. A compat build loads
 * the react→denext SERVER BUNDLES it just wrote (the same modules the prod server will
 * run), not the raw Next sources: importing those under Deno's own loader pulls the app's
 * whole npm dependency tree through it — 14 minutes on shadcn/ui's site.
 */
function fontModuleLoader(ctx: BuildContext): ModuleLoader {
  if (!ctx.compat) return defaultLoader;
  const moduleMap = compatModuleMapFromManifest(
    ctx.projectDir,
    ctx.paths.outDir,
    ctx.compatServerModules,
  );
  return createNextCompatServerLoader(defaultLoader, { moduleMap });
}

/**
 * This build's id, which keys its cached pages (see `PageCache`): `DENEXT_BUILD_ID` when the
 * deploy sets one — replicas built separately from one commit then share a page cache (use the
 * commit sha) — else a random one, so every build starts with a cold page cache. Random rather
 * than a content hash: a cached page also bakes in server-rendered content, which a redeploy
 * may change while the client output stays byte-identical.
 *
 * @param fromEnv The `DENEXT_BUILD_ID` value, if set.
 * @returns The build id.
 */
export function resolveBuildId(fromEnv: string | undefined): string {
  return fromEnv?.trim() || crypto.randomUUID().replaceAll("-", "").slice(0, 16);
}

/** `DENEXT_BUILD_ID` from the environment, or undefined (unset, or no `--allow-env`). */
function envBuildId(): string | undefined {
  try {
    return Deno.env.get("DENEXT_BUILD_ID");
  } catch {
    return undefined;
  }
}

/** The boundary `manifest.json` records: the Flight one, else the crawl's (null: no page). */
/** The fingerprint of the `DENEXT_ACTION_ID_SECRET` this build minted its ids under. */
function recordedEnvSecretDigest(): { actionIdSecretDigest: string } | Record<never, never> {
  const env = actionIdSecretEnvValue();
  return env ? { actionIdSecretDigest: actionIdSecretDigest(env) } : {};
}

function recordedBoundary(ctx: BuildContext) {
  const boundary = ctx.boundary ?? ctx.crawledBoundary;
  return boundary ? serializeBoundary(boundary, ctx.projectDir) : null;
}

/** The `manifest.json` document the prod server reads. */
function buildManifestFor(
  ctx: BuildContext,
  publicEnvKeys: string[],
  fonts: Record<string, string>,
  serverCopies: ServerCopiesManifest | null,
) {
  const pinnedId = envBuildId()?.trim();
  return {
    version: 1,
    // Keys this build's cached pages (the prod server passes it to `PageCache`). A pinned id
    // (`DENEXT_BUILD_ID`) also lets `denext start` sweep other builds from a shared store.
    buildId: resolveBuildId(pinnedId),
    // Seals the values bound to Server Actions (src/server/action-bound.ts): new per build, read
    // only by the server (`DENEXT_SERVER_ACTIONS_ENCRYPTION_KEY` overrides it for replicas built
    // separately).
    serverActionsKey: generateServerActionsKey(),
    // Mints the Server Action ids (src/server/action-ids.ts): new per build, read only by the
    // server. Absent when `DENEXT_ACTION_ID_SECRET` set it, which the server then needs too — its
    // fingerprint is recorded, so a server given another value refuses to start instead of
    // answering every action with "unknown".
    ...(ctx.actionIdSecret
      ? { actionIdSecret: ctx.actionIdSecret }
      : { actionIdSecretEnv: true, ...recordedEnvSecretDigest() }),
    ...(pinnedId ? { buildIdPinned: true } : {}),
    generatedRoutes: ctx.routes,
    flight: ctx.hasFlight,
    boundaryRoutes: ctx.boundaryRoutes.map((p) => p.routePath),
    // The client/server boundary the build crawled, so the prod server can skip re-crawling
    // the import graph at startup (paths relative to the project dir) — recorded for an app
    // with no Flight route too, whose start would otherwise spawn `deno info`.
    boundary: recordedBoundary(ctx),
    // Routes that ship no client JS (pure server-rendered HTML). The prod server reads
    // this to skip both the hydration <script> and the missing-bundle check.
    staticRoutes: ctx.staticRoutes,
    pages: ctx.manifest.pages.map((p) => p.routePath),
    api: ctx.manifest.api.map((a) => a.routePath),
    // next-compat: routes rendered via react→denext server bundles, and the
    // source-module → server-bundle map (paths relative to outDir) the prod server
    // rebuilds the loader from.
    nextCompat: ctx.compat,
    compatServerModules: ctx.compatServerModules,
    // next-compat: the server bundle points every stylesheet import at its shim (esbuild's CSS
    // shim plugin), so `denext start` needs no CSS import map, no re-exec and no `--allow-run`
    // (`buildServesCss`). Absent from an older compat build, whose start keeps the re-exec.
    ...(ctx.compat ? { compatCss: true } : {}),
    // The public-env vars the client bundles reference — the prod server ships only
    // these (∪ the `publicEnv` config allowlist) in each page's env island.
    publicEnvKeys,
    // Self-hosted Google fonts: Google stylesheet URL → local `@font-face` CSS. The prod
    // server installs this so those fonts render from `/_denext/fonts`.
    fonts,
    // The server render's platform-file redirects and module copies (./server-copies.ts), the
    // stylesheet imports pointed at their shims, so `denext start` walks and writes nothing and
    // needs no CSS import map. Absent for a next-compat build.
    ...(serverCopies ? { serverCopies } : {}),
  };
}

/**
 * Precompress the staged client assets (so `denext start` serves gzip with no per-request
 * CPU), atomically swap staging into `client/` (a same-filesystem rename, so `denext
 * start` never observes a half-written directory), then write `manifest.json` via a temp
 * file + rename so a reader never sees a partial document.
 */
async function swapAndWriteManifest(ctx: BuildContext, manifest: unknown): Promise<void> {
  await stashSourceMapsIfHidden(ctx.clientDir, ctx.paths.outDir);
  const gzCount = await precompressDir(ctx.clientDir);
  if (gzCount > 0) log(`precompressed ${gzCount} client asset(s) -> .gz`);
  // Rename the previous build ASIDE first, then the staging dir into place, then drop the
  // old one — so a `denext start` reading `client/` mid-build sees either the old or the new
  // tree, never a missing one.
  const previous = `${ctx.finalClientDir}.prev`;
  await Deno.remove(previous, { recursive: true }).catch(() => {});
  const hadPrevious = await Deno.rename(ctx.finalClientDir, previous).then(() => true, () => false);
  await Deno.rename(ctx.clientDir, ctx.finalClientDir);
  if (hadPrevious) await Deno.remove(previous, { recursive: true }).catch(() => {});
  const manifestPath = join(ctx.paths.outDir, "manifest.json");
  const manifestTmp = `${manifestPath}.tmp`;
  await Deno.writeTextFile(manifestTmp, JSON.stringify(manifest, null, 2));
  await Deno.rename(manifestTmp, manifestPath);
}

/** Size + gzip size of every `.js` in the final client dir (`.gz` siblings from precompress). */
async function clientChunks(finalClientDir: string): Promise<BundleChunk[]> {
  const chunks: BundleChunk[] = [];
  try {
    for await (const e of Deno.readDir(finalClientDir)) {
      if (!e.isFile || !e.name.endsWith(".js")) continue;
      const bytes = (await Deno.stat(join(finalClientDir, e.name))).size;
      let gzip: number | undefined;
      try {
        gzip = (await Deno.stat(join(finalClientDir, e.name + ".gz"))).size;
      } catch { /* no .gz (below the precompress floor) */ }
      chunks.push({ name: e.name, bytes, gzip });
    }
  } catch { /* no client dir → fully static */ }
  return chunks;
}

/** Bundle-size summary — the "0 KB by default / small bundles" story, made visible. */
async function summarizeBundles(ctx: BuildContext): Promise<void> {
  const chunks = await clientChunks(ctx.finalClientDir);
  for (
    const line of bundleSummaryLines(ctx.manifest.pages.length, ctx.staticRoutes.length, chunks)
  ) {
    log(line);
  }
}

/**
 * Finish the build: manifest inputs (public env, fonts), the atomic swap + manifest write,
 * typed modules (`<outDir>/routes.ts` + `api.ts`, best-effort), then plugin build steps
 * (after the swap so they can emit into the final output dir) and the size summary.
 */
export async function finalizeBuild(
  ctx: BuildContext,
  pluginBuildSteps: () => Promise<void>,
): Promise<void> {
  const publicEnvKeys = await timed("publicEnvKeys", () => collectPublicEnvKeys(ctx.clientDir));
  const fonts = await timed("selfHostPageFonts", () => selfHostPageFonts(ctx));
  // `<Script strategy="worker">`: the app's Partytown, swapped in with the client dir.
  await timed("partytown", () =>
    preparePartytown(
      ctx.paths.config,
      ctx.projectDir,
      join(ctx.clientDir, PARTYTOWN_BUILD_DIR),
    ));
  const serverCopies = await timed(
    "serverCopies",
    () => buildServerCopies(ctx.paths, ctx.compat, ctx.css?.importMap),
  );
  await timed(
    "swapAndWriteManifest",
    () => swapAndWriteManifest(ctx, buildManifestFor(ctx, publicEnvKeys, fonts, serverCopies)),
  );
  await timed("emitTypedModules", () =>
    emitTypedModules(ctx.manifest, {
      outDir: ctx.paths.outDir,
      configPath: ctx.paths.configPath,
    }));
  await timed("pluginBuildSteps", pluginBuildSteps);
  await timed("summarizeBundles", () => summarizeBundles(ctx));
}
