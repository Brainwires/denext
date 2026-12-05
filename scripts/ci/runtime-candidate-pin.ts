// The toolchain pin of an UNTAGGED runtime candidate, for .github/workflows/runtime-compat.yml's
// `runtime_run_id` mode: the compatibility proof run on a Brainwires/deno `denext_runtime.yml`
// release build (a `release_version` dispatch) before its `denext-runtime-v<version>` tag exists,
// so a runtime is proven against denext before it is tagged.
//
//   deno run -A scripts/ci/runtime-candidate-pin.ts <dir> --toolchain-pin-out <f> [--deno-dir <d>]
//
// `<dir>` holds that run's `manifest` artifact (manifest.json, SHA256SUMS) and this host's `cli-*`
// artifact (the CLI zip and the denort zip it was built with). The run's manifest names no tag and
// no URLs (manifest.py writes them for a tag build only), so it is given the ones the tag build
// would write, checked exactly as the tag path's `release-doc --unverified` checks a release
// (scripts/lib/runtime-release-doc.ts: every archive against SHA256SUMS), and the pin's URLs for
// the archives in `<dir>` are then pointed at those files (`file://`: the toolchain install reads
// them through `fetch` and re-checks each SHA-256 as for a download). `--deno-dir` also seeds the
// CLI's own denort cache (`<DENO_DIR>/dl/denext/v<version>/`, verified against the SHA-256 the CLI
// embeds), so a raw `deno compile` finds the denort the release would serve.

import { join, resolve, toFileUrl } from "@std/path";
import { releaseDocument } from "../lib/runtime-release-doc.ts";
import type { DenoToolchainArtifact, DenoToolchainPin } from "../../src/build/deno-toolchain.ts";

/** The fork repository whose releases the tag build would publish. */
const FORK = "Brainwires/deno";

/** A release build's version (no `+ci.N` build metadata: a branch build is never a candidate). */
const RELEASE_VERSION = /^3\.0\.0-denext\.\d+$/;

/**
 * The release tag of a candidate's manifest version.
 *
 * @param version The manifest's `version`.
 * @returns `denext-runtime-v<version>`.
 * @throws {Error} When the version is not a release build's (a branch build stamps `+ci.N`).
 */
export function candidateTag(version: unknown): string {
  if (typeof version !== "string" || !RELEASE_VERSION.test(version)) {
    throw new Error(
      `the run's manifest version ${JSON.stringify(version)} is not a release build's ` +
        "(dispatch denext_runtime.yml with release_version: true)",
    );
  }
  return `denext-runtime-v${version}`;
}

/**
 * The manifest the tag build of `tag` would write: the same, with its `tag` and every archive's
 * release download URL (manifest.py's `describe`).
 *
 * @param manifest The run's manifest.json.
 * @param tag The release tag.
 * @returns The manifest as a tag build writes it.
 */
export function asTagManifest(manifest: unknown, tag: string): unknown {
  const base = `https://github.com/${FORK}/releases/download/${tag}`;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v === null || typeof v !== "object") return v;
    const o = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    if (typeof o.file === "string" && "url" in o && o.url == null) o.url = `${base}/${o.file}`;
    return o;
  };
  return { ...(walk(manifest) as Record<string, unknown>), tag };
}

/**
 * The pin with each archive present in `dir` downloaded from that file instead of the release
 * (and no fallbacks); archives of other hosts keep the release URL (never fetched here).
 *
 * @param pin The candidate's toolchain pin.
 * @param present Whether `dir` holds a file name.
 * @param dir The artifacts directory (absolute).
 * @returns The local pin.
 */
export function localPin(
  pin: DenoToolchainPin,
  present: (file: string) => boolean,
  dir: string,
): DenoToolchainPin {
  const local = (table?: Readonly<Record<string, DenoToolchainArtifact>>) =>
    table && Object.fromEntries(
      Object.entries(table).map(([key, a]) => {
        if (!present(a.file)) return [key, a];
        const { fallbacks: _f, ...rest } = a;
        return [key, { ...rest, url: toFileUrl(join(dir, a.file)).href }];
      }),
    );
  return {
    ...pin,
    targets: local(pin.targets)!,
    ...(pin.denort ? { denort: local(pin.denort) } : {}),
  };
}

function exists(path: string): boolean {
  try {
    return Deno.statSync(path).isFile;
  } catch {
    return false;
  }
}

/**
 * The candidate's toolchain pin from the artifacts in `dir` (see the module header).
 *
 * @param dir The artifacts directory (absolute).
 * @returns The pin, this host's archives read from `dir`.
 * @throws {Error} When the run is not a release build, any check fails, or `dir` holds none of
 *   the candidate's archives.
 */
export async function candidatePin(dir: string): Promise<DenoToolchainPin> {
  const manifest = JSON.parse(await Deno.readTextFile(join(dir, "manifest.json")));
  const tag = candidateTag(manifest?.version);
  const tmp = await Deno.makeTempDir();
  try {
    const manifestFile = join(tmp, "manifest.json");
    await Deno.writeTextFile(manifestFile, JSON.stringify(asTagManifest(manifest, tag)));
    const doc = await releaseDocument(tag, {
      manifest: manifestFile,
      sums: join(dir, "SHA256SUMS"),
      unverified: true,
    });
    const pin = localPin(doc.toolchain, (f) => exists(join(dir, f)), dir);
    if (localFiles(pin).length === 0) {
      throw new Error(`${dir} holds none of the candidate's archives`);
    }
    return pin;
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}

/** The archives a pin reads from local files. */
function localFiles(pin: DenoToolchainPin): string[] {
  return [...Object.values(pin.targets), ...Object.values(pin.denort ?? {})]
    .filter((a) => a.url.startsWith("file:")).map((a) => a.file);
}

/**
 * Seed the CLI's own denort cache with the local denort zips, as it caches a verified download
 * (cli/standalone/binary.rs): `<denoDir>/dl/denext/v<version>/<archive>` and `<archive>.sha256`;
 * it re-hashes both against the SHA-256 it embeds before using them.
 *
 * @param pin The candidate pin ({@linkcode candidatePin}).
 * @param dir The artifacts directory.
 * @param denoDir The DENO_DIR the legs use.
 * @returns The files seeded.
 */
export async function seedDenortCache(
  pin: DenoToolchainPin,
  dir: string,
  denoDir: string,
): Promise<string[]> {
  const cache = join(denoDir, "dl", "denext", `v${pin.version}`);
  const seeded: string[] = [];
  for (const a of Object.values(pin.denort ?? {})) {
    if (!a.url.startsWith("file:")) continue;
    await Deno.mkdir(cache, { recursive: true });
    await Deno.copyFile(join(dir, a.file), join(cache, a.file));
    await Deno.writeTextFile(join(cache, `${a.file}.sha256`), `${a.sha256}  ${a.file}\n`);
    seeded.push(join(cache, a.file));
  }
  return seeded;
}

async function main(args: string[]) {
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const dir = args[0]?.startsWith("--") === false ? resolve(args[0]) : undefined;
  const pinOut = flag("--toolchain-pin-out");
  if (!dir || !pinOut) {
    throw new Error(
      "usage: runtime-candidate-pin.ts <dir> --toolchain-pin-out <f> [--deno-dir <d>]",
    );
  }
  const pin = await candidatePin(dir);
  await Deno.writeTextFile(pinOut, JSON.stringify(pin, null, 2) + "\n");
  console.log(`wrote the ${pin.version} candidate pin (${localFiles(pin).join(", ")})`);
  const denoDir = flag("--deno-dir");
  for (const f of denoDir ? await seedDenortCache(pin, dir, denoDir) : []) {
    console.log(`seeded ${f}`);
  }
}

if (import.meta.main) await main(Deno.args);
