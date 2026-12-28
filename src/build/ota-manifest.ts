// The build side of over-the-air UI updates: walk a static export, hash every file and
// write `_denext/ota.json` into it. `denext export` runs it as its last step when
// `spa.ota` is on, and `denext ota manifest <dir>` runs it on demand (for an app that
// post-processes its export, e.g. swapping brand icons in, and must re-stamp afterwards).
// The version algorithm lives in src/mobile/ota-manifest.ts, shared with the client; signing
// (a key given, or DENEXT_OTA_SIGNING_KEY) lives in ./ota-signing.ts.

import { dirname, join } from "@std/path";
import {
  isExcludedFromOtaManifest,
  isOtaManifestPath,
  isOtaPlatform,
  makeOtaManifest,
  OTA_MANIFEST_PATH,
  OTA_PLATFORM_PATH,
  type OtaManifest,
  type OtaManifestFile,
  type OtaManifestMeta,
  sha256Hex,
} from "@denext/mobile/ota-manifest";
import { signOtaManifest } from "./ota-signing.ts";

/** Every regular file under `dir`, as forward-slash paths prefixed with `prefix`. */
async function listFiles(dir: string, prefix: string): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory) out.push(...await listFiles(join(dir, entry.name), rel));
    // Only regular files: a symlink is skipped, so the manifest never lists a path that
    // resolves outside the web root.
    else if (entry.isFile) out.push(rel);
  }
  return out;
}

/**
 * Hash every file of the web root `dir` (minus `*.gz` and the manifest itself) into an
 * {@linkcode OtaManifest}.
 *
 * @param dir The web root (e.g. `out/`).
 * @param meta Optional `required` / `notes` / `sequence` / `minNative` / `nativeFingerprint` to
 *   carry (never part of the version).
 * @returns The manifest, files sorted by path.
 * @throws RangeError when a file's path holds a control character (U+0000–U+001F, U+007F): such
 *   a path could forge the lines the version hashes, so no side of OTA accepts it.
 */
export async function collectOtaManifest(
  dir: string,
  meta: OtaManifestMeta = {},
): Promise<OtaManifest> {
  // A platform export's stamp names its target (`denext export --platform`): the manifest says
  // so too, unless the caller named one (which must then agree — `makeOtaManifest` checks).
  const stamped = await readPlatformStamp(dir);
  if (stamped !== null && meta.platform === undefined) meta = { ...meta, platform: stamped };
  const paths = (await listFiles(dir, "")).filter((p) => !isExcludedFromOtaManifest(p));
  const bad = paths.find((p) => !isOtaManifestPath(p));
  if (bad !== undefined) {
    throw new RangeError(
      `${JSON.stringify(bad)} holds a control character, so it cannot be listed in an OTA manifest`,
    );
  }
  const files: OtaManifestFile[] = [];
  for (const path of paths) {
    const bytes = await Deno.readFile(join(dir, ...path.split("/")));
    files.push({ path, sha256: await sha256Hex(bytes), size: bytes.byteLength });
  }
  return await makeOtaManifest(files, meta);
}

/**
 * The export's {@linkcode OTA_PLATFORM_PATH} stamp (its target, trimmed), or null without one. A
 * stamp with stray whitespace still names its target, and then fails the manifest's stamp check
 * (its bytes are not the target's) instead of passing for an unknown one.
 */
export async function readPlatformStamp(dir: string): Promise<string | null> {
  try {
    return (await Deno.readTextFile(join(dir, ...OTA_PLATFORM_PATH.split("/")))).trim();
  } catch {
    return null;
  }
}

/**
 * Write `dir`'s {@linkcode OTA_PLATFORM_PATH} stamp: the target a platform export was built for.
 * `denext export --platform` writes it; the OTA manifest then names that target, and the signed
 * version covers the stamp.
 *
 * A `web` export carries no stamp (every shell takes it), so `web` writes nothing.
 *
 * @param dir The export (web root).
 * @param platform The target.
 * @throws RangeError when `platform` is not an export target; an Error when the export already
 *   carries another target's stamp.
 */
export async function writePlatformStamp(dir: string, platform: string): Promise<void> {
  if (!isOtaPlatform(platform)) throw new RangeError(`${platform} is not an export target`);
  const current = await readPlatformStamp(dir);
  if (current === platform || (current === null && platform === "web")) return;
  if (current !== null) {
    throw new Error(
      `${dir} is the ${current} export (${OTA_PLATFORM_PATH}); export again with ` +
        `\`denext export --platform ${platform}\` instead of relabelling it`,
    );
  }
  const target = join(dir, ...OTA_PLATFORM_PATH.split("/"));
  await Deno.mkdir(dirname(target), { recursive: true });
  await Deno.writeTextFile(target, platform);
}

/** The default signed `sequence`: the current Unix time in whole seconds. */
export function defaultOtaSequence(now: number = Date.now()): number {
  return Math.floor(now / 1000);
}

/** How long a signed manifest is accepted when no expiry is given, in days. */
export const OTA_DEFAULT_EXPIRY_DAYS = 30;

/**
 * The default signed `expiresAt`: {@linkcode OTA_DEFAULT_EXPIRY_DAYS} (or `days`) from `now`, in
 * whole Unix seconds.
 */
export function defaultOtaExpiry(
  now: number = Date.now(),
  days: number = OTA_DEFAULT_EXPIRY_DAYS,
): number {
  return Math.floor(now / 1000) + Math.round(days * 24 * 60 * 60);
}

/**
 * (Re)write `<dir>/_denext/ota.json` for the web root `dir`.
 *
 * The manifest is written last and atomically (a temporary file in `_denext/`, then a rename),
 * so a server re-reading it never sees half a file. Swapping a whole export under a running
 * server is still not atomic: export into a new directory and switch to it (a symlink, or the
 * server's configured directory) once its manifest is written.
 *
 * @param dir The web root (e.g. `out/`); it must contain an `index.html`.
 * @param meta Optional `required` / `notes` / `sequence` / `minNative` / `nativeFingerprint` /
 *   `expiresAt` / `platform` / `appId`; a key left out is left out of the manifest, except that a
 *   signed manifest (or one given an `expiresAt` or an `appId`) without a `sequence` gets
 *   {@linkcode defaultOtaSequence}, and a signed
 *   one without an `expiresAt` gets {@linkcode defaultOtaExpiry} (30 days), so it is signed with
 *   the v4 payload (v5 with an `appId`).
 * @param signingKey An ECDSA P-256 private key (`loadOtaSigningKey`): the manifest then carries
 *   a `signature` over its version and metadata.
 * @returns The manifest written.
 * @throws When `dir` has no `index.html` (the native side refuses such a UI), when
 *   `meta.notes` is too long, or when a path or number is not allowed in a manifest.
 */
export async function writeOtaManifest(
  dir: string,
  meta: OtaManifestMeta = {},
  signingKey?: CryptoKey,
  pqcSigningKey?: CryptoKey,
): Promise<OtaManifest> {
  try {
    if (!(await Deno.stat(join(dir, "index.html"))).isFile) throw new Error("not a file");
  } catch {
    throw new Error(`${dir} has no index.html, so it is not a web root an app can boot`);
  }
  const now = Date.now();
  let stamped = meta;
  const needsSequence = signingKey || meta.expiresAt !== undefined || meta.appId !== undefined;
  if (needsSequence && meta.sequence === undefined) {
    stamped = { ...stamped, sequence: defaultOtaSequence(now) };
  }
  if (signingKey && meta.expiresAt === undefined) {
    stamped = { ...stamped, expiresAt: defaultOtaExpiry(now) };
  }
  // `denext ota manifest --platform` on an export without a stamp: stamp it first, so the
  // version covers the target.
  if (meta.platform !== undefined) await writePlatformStamp(dir, meta.platform);
  const collected = await collectOtaManifest(dir, stamped);
  const manifest = signingKey
    ? await signOtaManifest(collected, signingKey, pqcSigningKey)
    : collected;
  const target = join(dir, ...OTA_MANIFEST_PATH.split("/"));
  await Deno.mkdir(dirname(target), { recursive: true });
  const temp = await Deno.makeTempFile({ dir: dirname(target), prefix: ".ota-", suffix: ".tmp" });
  try {
    await Deno.writeTextFile(temp, JSON.stringify(manifest) + "\n");
    // makeTempFile creates 0600; the manifest is as public as the files it lists.
    if (Deno.build.os !== "windows") await Deno.chmod(temp, 0o644);
    await Deno.rename(temp, target);
  } catch (err) {
    await Deno.remove(temp).catch(() => {});
    throw err;
  }
  return manifest;
}
