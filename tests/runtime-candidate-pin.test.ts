// scripts/ci/runtime-candidate-pin.ts: an untagged runtime candidate's toolchain pin for
// runtime-compat.yml's `runtime_run_id` mode — only a release build's version, the manifest as the
// tag build would write it (so the tag path's checks apply unchanged), and this host's archives
// read from the downloaded artifacts.

import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { join, toFileUrl } from "@std/path";
import {
  asTagManifest,
  candidatePin,
  candidateTag,
  localPin,
  seedDenortCache,
} from "../scripts/ci/runtime-candidate-pin.ts";
import type { DenoToolchainPin } from "../src/build/deno-toolchain.ts";

Deno.test("candidateTag: a release build's version only", () => {
  assertEquals(candidateTag("3.0.0-denext.39"), "denext-runtime-v3.0.0-denext.39");
  for (const bad of ["3.0.0-denext.39+ci.4", "3.0.0-rc.9", "", null, 39]) {
    assertThrows(() => candidateTag(bad), Error, "not a release build's");
  }
});

Deno.test("asTagManifest: the tag and each archive's release URL, nothing else", () => {
  const tag = "denext-runtime-v3.0.0-denext.39";
  const base = `https://github.com/Brainwires/deno/releases/download/${tag}`;
  const run = {
    schema: 1,
    version: "3.0.0-denext.39",
    tag: null,
    build: { run: "https://github.com/Brainwires/deno/actions/runs/1" },
    cli: { "x86_64-unknown-linux-gnu": { file: "deno-cli.zip", url: null, sha256: "a" } },
    targets: { t: { webview: { file: "rt.tar.gz", url: null } } },
    list: [{ file: "x.zip", url: null }],
    kept: { file: "y.zip", url: "https://elsewhere/y.zip" },
  };
  assertEquals(asTagManifest(run, tag), {
    ...run,
    tag,
    cli: {
      "x86_64-unknown-linux-gnu": {
        file: "deno-cli.zip",
        url: `${base}/deno-cli.zip`,
        sha256: "a",
      },
    },
    targets: { t: { webview: { file: "rt.tar.gz", url: `${base}/rt.tar.gz` } } },
    list: [{ file: "x.zip", url: `${base}/x.zip` }],
  });
});

Deno.test("localPin: this host's archives from the artifacts, no fallbacks; the rest untouched", () => {
  const remote = (file: string) => ({
    file,
    url: `https://github.com/Brainwires/deno/releases/download/t/${file}`,
    sha256: "0".repeat(64),
    format: "zip" as const,
    fallbacks: [{ url: "https://mirror/" + file }],
  });
  const pin = {
    schema: 1,
    version: "3.0.0-denext.39",
    targets: { "linux-x86_64": remote("cli-linux.zip"), "darwin-aarch64": remote("cli-mac.zip") },
    denort: { "linux-x86_64": remote("denort-linux.zip") },
  } as unknown as DenoToolchainPin;
  const here = new Set(["cli-linux.zip", "denort-linux.zip"]);
  const out = localPin(pin, (f) => here.has(f), "/tmp/cand");
  assertEquals(out.targets["linux-x86_64"].url, "file:///tmp/cand/cli-linux.zip");
  assertEquals(out.targets["linux-x86_64"].fallbacks, undefined);
  assertEquals(out.targets["linux-x86_64"].sha256, "0".repeat(64));
  assertEquals(out.denort!["linux-x86_64"].url, "file:///tmp/cand/denort-linux.zip");
  assertEquals(out.targets["darwin-aarch64"], pin.targets["darwin-aarch64"]);
});

Deno.test("candidatePin: a branch build's run is refused before anything is read", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      join(dir, "manifest.json"),
      JSON.stringify({ schema: 1, version: "3.0.0-denext.39+ci.2" }),
    );
    await assertRejects(() => candidatePin(dir), Error, "release_version: true");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("seedDenortCache: the local denort zips where the CLI caches a verified one", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = "deno-denort-3.0.0-denext.39-x86_64-unknown-linux-gnu.zip";
    await Deno.writeTextFile(join(dir, file), "zip");
    const sha256 = "a".repeat(64);
    const pin = {
      schema: 1,
      version: "3.0.0-denext.39",
      targets: {},
      denort: {
        "linux-x86_64": { file, url: toFileUrl(join(dir, file)).href, sha256, format: "zip" },
        "darwin-aarch64": { file: "mac.zip", url: "https://github.com/x/mac.zip", sha256 },
      },
    } as unknown as DenoToolchainPin;
    const denoDir = join(dir, "deno-dir");
    const cache = join(denoDir, "dl", "denext", "v3.0.0-denext.39");
    assertEquals(await seedDenortCache(pin, dir, denoDir), [join(cache, file)]);
    assertEquals(await Deno.readTextFile(join(cache, file)), "zip");
    assertEquals(await Deno.readTextFile(join(cache, `${file}.sha256`)), `${sha256}  ${file}\n`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("runtime-compat.yml: a tag or a candidate run, exactly one; the candidate's own pin", async () => {
  const yml = await Deno.readTextFile(
    new URL("../.github/workflows/runtime-compat.yml", import.meta.url),
  );
  assertStringIncludes(yml, 'echo "::error::give tag or runtime_run_id, not both"');
  assertStringIncludes(yml, "deno run -A scripts/ci/runtime-candidate-pin.ts");
  assertStringIncludes(yml, "repository: Brainwires/deno");
  assertStringIncludes(yml, 'case "$branch" in train/*|rel/*|development-denext) ;;');
});
