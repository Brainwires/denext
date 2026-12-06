// scripts/gen-nix-package.ts (through scripts/gen-package-manifests.ts): the Nix flake the release
// job generates from SHA256SUMS and the Deno toolchain pin. sources.json must name exactly the
// release's archives and the pin's toolchain zips, by SRI hash, for every system; flake.nix and
// package.nix must not depend on the release at all.

import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import {
  archiveName,
  MANIFEST_TARGETS,
  nixManifests,
  packageManifests,
  parseSums,
} from "../scripts/gen-package-manifests.ts";
import { NIX_SYSTEMS, type NixSources, sriHash } from "../scripts/gen-nix-package.ts";

const TARGETS = Object.values(MANIFEST_TARGETS);
const SUMS = TARGETS.map((t, i) => `${String(i + 1).repeat(64)}  ${archiveName(t)}`).join("\n");
const TOOLCHAIN = {
  version: "3.0.0-denext.40",
  targets: Object.fromEntries(
    ["darwin-aarch64", "darwin-x86_64", "linux-aarch64", "linux-x86_64", "windows-x86_64"].map(
      (
        key,
        i,
      ) => [key, {
        url: `https://example.test/deno-${key}.zip`,
        sha256: "abcdef0" + i + "f".repeat(56),
      }],
    ),
  ),
};
const RELEASE = { tag: "v4.26.0", sums: parseSums(SUMS), toolchain: TOOLCHAIN };
const DL = "https://github.com/Brainwires/denext/releases/download/v4.26.0";

Deno.test("nix: SRI hashes are base64 of the digest's bytes", () => {
  // printf '' | sha256sum, and Nix's own spelling of it.
  assertEquals(
    sriHash("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
    "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
  );
  assertEquals(
    sriHash("E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855"),
    sriHash("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
  );
  assertThrows(() => sriHash("abc"), Error, "not a SHA-256");
});

Deno.test("nix: sources.json pins every system's archive and toolchain by SRI hash", () => {
  const sources = JSON.parse(nixManifests(RELEASE)["sources.json"]) as NixSources;
  assertEquals(sources.version, "4.26.0");
  assertEquals(sources.toolchainVersion, "3.0.0-denext.40");
  assertEquals(Object.keys(sources.systems).sort(), [
    "aarch64-darwin",
    "aarch64-linux",
    "x86_64-darwin",
    "x86_64-linux",
  ]);
  const sums = RELEASE.sums;
  for (const [system, { triple, pinKey }] of Object.entries(NIX_SYSTEMS)) {
    const s = sources.systems[system];
    assertEquals(s.denext, {
      url: `${DL}/denext-${triple}.tar.gz`,
      hash: sriHash(sums.get(`denext-${triple}.tar.gz`)!),
    });
    assertEquals(s.toolchain, {
      url: TOOLCHAIN.targets[pinKey].url,
      hash: sriHash(TOOLCHAIN.targets[pinKey].sha256),
    });
    assert(s.denext.hash.startsWith("sha256-") && s.denext.hash.endsWith("="));
  }
});

Deno.test("nix: flake.nix and package.nix are the same for every release", () => {
  const a = nixManifests(RELEASE);
  const b = nixManifests({ ...RELEASE, tag: "v9.0.0", toolchain: { ...TOOLCHAIN, version: "x" } });
  assertEquals(a["flake.nix"], b["flake.nix"]);
  assertEquals(a["package.nix"], b["package.nix"]);
  assert(a["sources.json"] !== b["sources.json"]);
  for (const text of [a["flake.nix"], a["package.nix"]]) {
    assert(
      !text.includes("4.26.0") && !text.includes("3.0.0-denext"),
      "no version in the Nix files",
    );
    assert(!text.includes("sha256-"), "no hash in the Nix files");
  }
});

Deno.test("nix: package.nix patches Linux binaries and hands denext the packaged toolchain", () => {
  const pkg = nixManifests(RELEASE)["package.nix"];
  assertStringIncludes(pkg, "lib.importJSON ./sources.json");
  assertStringIncludes(pkg, "lib.optionals isLinux [ autoPatchelfHook ]");
  assertStringIncludes(pkg, "stdenv.cc.cc.lib");
  assertStringIncludes(pkg, "dontStrip = true;");
  assertStringIncludes(
    pkg,
    '--set DENEXT_PACKAGED_TOOLCHAIN "${toolchain}/libexec/denext-deno"',
  );
  for (
    const meta of [
      "license = lib.licenses.mit;",
      "sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];",
      'mainProgram = "denext";',
      "platforms = builtins.attrNames sources.systems;",
    ]
  ) assertStringIncludes(pkg, meta);
  const flake = nixManifests(RELEASE)["flake.nix"];
  for (const part of ["packages = ", "apps = ", "checks = ", "overlays.default = "]) {
    assertStringIncludes(flake, part);
  }
  assertStringIncludes(flake, 'grep -F "denext ${sources.version} (binary)"');
});

Deno.test("nix: the flake files ship with the other manifests only when the pin is given", () => {
  const all = packageManifests(RELEASE);
  assertEquals(Object.keys(all).length, 8);
  for (const name of ["flake.nix", "package.nix", "sources.json"]) assert(name in all, name);
  assertEquals(Object.keys(packageManifests({ tag: "v4.26.0", sums: RELEASE.sums })).length, 5);
});

Deno.test("nix: a missing archive or toolchain build fails instead of shipping a bad flake", () => {
  const noLinuxArm = SUMS.split("\n").filter((l) => !l.includes("aarch64-unknown-linux")).join(
    "\n",
  );
  assertThrows(
    () => nixManifests({ ...RELEASE, sums: parseSums(noLinuxArm) }),
    Error,
    "denext-aarch64-unknown-linux-gnu.tar.gz",
  );
  const { "darwin-x86_64": _gone, ...rest } = TOOLCHAIN.targets;
  assertThrows(
    () => nixManifests({ ...RELEASE, toolchain: { ...TOOLCHAIN, targets: rest } }),
    Error,
    "no darwin-x86_64 build",
  );
  assertThrows(
    () => nixManifests({ ...RELEASE, toolchain: { ...TOOLCHAIN, version: null } }),
    Error,
    "names no version",
  );
  assertThrows(() => nixManifests({ tag: "v1.0.0", sums: RELEASE.sums }), Error, "toolchain pin");
});
