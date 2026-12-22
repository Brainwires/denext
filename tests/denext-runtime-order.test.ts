// The runtime fork's `3.0.0-denext.N` releases (after `3.0.0-rc.6`) against every gate denext
// keys on a runtime version: each "from 3.0.0-rc.N" feature is on for them, and the toolchain
// cache sorts them newest and prunes the release candidates they replace.

import { assert, assertEquals, assertFalse } from "@std/assert";
import { join } from "@std/path";
import {
  FIRST_MARKER_RUNTIME,
  FIRST_OWN_VERSION_RUNTIME,
  MIN_DENEXT_RUNTIME,
} from "../src/build/deno-version.ts";
import { DENO_TOOLCHAIN } from "../src/build/deno-toolchain.ts";
import { DESKTOP_RUNTIME_PIN } from "../src/build/desktop-runtime.ts";
import {
  JAIL_HARDENED_RELEASE,
  jailHostListsSupported,
  jailRuntime,
  UPSTREAM_BY_NAME_RELEASE,
  upstreamByNameAdvice,
} from "../src/build/jail-scripts.ts";
import {
  listToolchainCache,
  planToolchainRemoval,
  type ToolchainVersionsInUse,
} from "../src/build/toolchain-prune.ts";
import { compareDenoVersions } from "../src/build/deno-version.ts";

const DENEXT_LINE = ["3.0.0-denext.1", "3.0.0-denext.2", "3.0.0-denext.10"];

Deno.test("3.0.0-denext.N is past every 3.0.0-rc.N gate", () => {
  // denext 5.0 runs only on MIN_DENEXT_RUNTIME or later, so the gates at or below it (net split,
  // legacy abort, idle trim, the default jail) are gone; the later ones stay.
  for (
    const gate of [
      FIRST_OWN_VERSION_RUNTIME,
      FIRST_MARKER_RUNTIME,
      UPSTREAM_BY_NAME_RELEASE,
      "3.0.0-rc.6",
    ]
  ) {
    for (const v of DENEXT_LINE) assert(compareDenoVersions(v, gate) > 0, `${v} vs ${gate}`);
  }
  for (const v of DENEXT_LINE) assert(jailHostListsSupported(v), v);
  // The last release candidate keeps its answers.
  assert(jailHostListsSupported("3.0.0-rc.6"));
  assertFalse(jailHostListsSupported("3.0.0-rc.5"));
});

Deno.test("denext 5.0's minimum is the runtime 4.12.0 pins: 3.0.0-denext.8, past every rc", () => {
  assertEquals(MIN_DENEXT_RUNTIME, "3.0.0-denext.8");
  for (const v of ["3.0.0-rc.5", "3.0.0-rc.7", "3.0.0-denext.1", "3.0.0-denext.7"]) {
    assert(compareDenoVersions(v, MIN_DENEXT_RUNTIME) < 0, v);
  }
  for (const v of ["3.0.0-denext.8", "3.0.0-denext.10", "3.0.0"]) {
    assert(compareDenoVersions(v, MIN_DENEXT_RUNTIME) >= 0, v);
  }
});

Deno.test("the checked-in toolchain and desktop rollback pins are at or above MIN_DENEXT_RUNTIME", () => {
  assert(DENO_TOOLCHAIN.rollback?.version, "toolchain pin names a rollback");
  assert(DESKTOP_RUNTIME_PIN.rollback?.version, "desktop runtime pin names a rollback");
  assert(
    compareDenoVersions(DENO_TOOLCHAIN.rollback.version, MIN_DENEXT_RUNTIME) >= 0,
    `toolchain rollback ${DENO_TOOLCHAIN.rollback.version} is older than ${MIN_DENEXT_RUNTIME}`,
  );
  assert(
    compareDenoVersions(DESKTOP_RUNTIME_PIN.rollback.version, MIN_DENEXT_RUNTIME) >= 0,
    `desktop rollback ${DESKTOP_RUNTIME_PIN.rollback.version} is older than ${MIN_DENEXT_RUNTIME}`,
  );
});

Deno.test("the hardened jail's gate is 3.0.0-denext.1: rc.6 below, denext.1 and denext.2 at or above", () => {
  assertEquals(JAIL_HARDENED_RELEASE, "3.0.0-denext.1");
  for (const v of ["3.0.0-rc.5", "3.0.0-rc.6", "3.0.0-rc.7"]) {
    assert(compareDenoVersions(v, JAIL_HARDENED_RELEASE) < 0, v);
    const rt = jailRuntime(v);
    assertFalse(rt.knownPackages || rt.confinementInfo || rt.packageJsonHome, v);
  }
  for (const v of DENEXT_LINE) {
    assert(compareDenoVersions(v, JAIL_HARDENED_RELEASE) >= 0, v);
    const rt = jailRuntime(v);
    assert(rt.knownPackages && rt.confinementInfo && rt.packageJsonHome, v);
  }
});

Deno.test("3.0.0-denext.N has upstreamByName: a proxy in the env gets the advice", () => {
  const advice = (version: string) =>
    upstreamByNameAdvice({
      output: "error: script 'postinstall' in 'sharp@0.34.0' failed with exit code 1\n" +
        "  getaddrinfo ENOTFOUND github.com\n",
      denoJson: { supplyChain: { jailScripts: { packages: { sharp: { net: ["github.com"] } } } } },
      env: (name) => name === "HTTPS_PROXY" ? "http://proxy.internal:3128" : undefined,
      version,
    });
  assertEquals(advice("3.0.0-rc.5"), [], "before upstreamByName");
  const rc6 = advice("3.0.0-rc.6");
  assert(rc6.length > 0, "rc.6 has upstreamByName");
  for (const v of DENEXT_LINE) assertEquals(advice(v), rc6, v);
});

Deno.test("toolchain cache: 3.0.0-denext.N lists newest; prune keeps it and drops the rc", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-runtime-order-" });
  try {
    const roots = { deno: join(dir, "denext-deno"), desktop: join(dir, "denext-desktop-runtime") };
    for (const v of ["3.0.0-denext.2", "3.0.0-rc.6", "3.0.0-denext.10", "2.9.7-denext.22"]) {
      await Deno.mkdir(join(roots.deno, v, "x86_64-target"), { recursive: true });
    }
    const entries = await listToolchainCache(roots);
    assertEquals(
      entries.map((e) => e.version),
      ["2.9.7-denext.22", "3.0.0-rc.6", "3.0.0-denext.2", "3.0.0-denext.10"],
    );
    const inUse: ToolchainVersionsInUse = {
      deno: ["3.0.0-denext.10"],
      desktopRuntime: [],
      gleam: [],
      fastlane: [],
    };
    const plan = planToolchainRemoval(entries, { action: "prune" }, inUse);
    assertEquals(
      plan.remove.map((e) => e.version),
      ["2.9.7-denext.22", "3.0.0-rc.6", "3.0.0-denext.2"],
    );
    assertEquals(plan.inUse.map((e) => e.version), ["3.0.0-denext.10"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
