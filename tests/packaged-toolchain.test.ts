// src/build/packaged-toolchain.ts: `DENEXT_PACKAGED_TOOLCHAIN=<dir>`, the Deno toolchain a package
// manager (Nix) installed. It runs with no download and no hash, but only when its `deno --version`
// is denext's Deno of exactly the pinned version; anything else refuses with the fix. The explicit
// `DENEXT_DENO` choices win over it, and `status` / the esbuild and TypeScript lookups follow it.
// A revoked packaged version still runs, with a warning naming the package's upgrade (the list is
// signed with a TEST key through the test-only DENEXT_REVOCATION_KEYS_FILE seam), and a runtime
// selection naming another version is ignored with one notice.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join, resolve } from "@std/path";
import {
  type DenoToolchainPin,
  DenoToolchainRequiredError,
  denoToolchainStatus,
  resolveDenoToolchain,
  toolchainEsbuild,
  toolchainTsgo,
  toolchainTsgoLsp,
} from "../src/build/deno-toolchain.ts";
import { ESBUILD_VERSION } from "../src/build/esbuild/version.ts";
import {
  checkPackagedToolchain,
  PACKAGED_TOOLCHAIN_ENV,
  packagedToolchainDir,
} from "../src/build/packaged-toolchain.ts";
import { cliUpgradeCommand } from "../src/build/cli-upgrade-hint.ts";
import {
  freshRevocationList,
  honourRevocationKeysFileForTests,
  REVOCATION_KEYS_FILE_ENV,
  REVOCATION_NOTICED_ENV,
  revocationKeySetId,
  type RuntimeRevocation,
  signRevocationList,
} from "../src/build/runtime-revocations.ts";
import { toBase64 } from "../src/build/ota-signing.ts";

// The keys file is honoured only under this test-only switch (never by the variable alone).
honourRevocationKeysFileForTests();

const TARGET = "linux-x86_64";
const VERSION = "9.9.9-denext.1";
const offline: typeof fetch = () => Promise.reject(new TypeError("network unreachable"));
const allGranted = () => Promise.resolve([]);
const envOf = (vars: Record<string, string>) => (name: string) => vars[name];
const denextOutput = (version: string) =>
  `deno ${version} (release, x86_64-unknown-linux-gnu)\nv8 15.8\ntypescript 7.0.2\n` +
  "denext 4.25.1 (Brainwires)\n";

const PIN: DenoToolchainPin = {
  schema: 1,
  version: VERSION,
  targets: {
    [TARGET]: {
      file: "deno.zip",
      url: "http://127.0.0.1:9/deno.zip",
      sha256: "0".repeat(64),
      esbuild: { version: ESBUILD_VERSION, sha256: "1".repeat(64) },
      tsgo: { version: "7.0.2", sha256: "2".repeat(64), treeSha256: "3".repeat(64) },
      tsgoLsp: { version: "7.1.0-beta", sha256: "4".repeat(64), treeSha256: "5".repeat(64) },
    },
  },
};

/** A packaged toolchain directory holding `deno` (and, with `full`, esbuild + typescript-check). */
async function packagedDir(full = false): Promise<string> {
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(join(dir, "deno"), "#!/bin/sh\n");
  if (full) {
    await Deno.writeTextFile(join(dir, "esbuild"), "#!/bin/sh\n");
    await Deno.mkdir(join(dir, "typescript-check"));
    await Deno.writeTextFile(join(dir, "typescript-check", "tsc"), "#!/bin/sh\n");
  }
  return dir;
}

/** The resolver's options for a packaged `dir` whose `deno --version` prints `output`. */
function options(dir: string, cacheRoot: string, output: string | null, extra = {}) {
  const asked: string[] = [];
  return {
    asked,
    opts: {
      env: envOf({ [PACKAGED_TOOLCHAIN_ENV]: dir, ...extra }),
      pin: PIN,
      target: TARGET,
      os: "linux",
      cacheRoot,
      fetch: offline,
      missingGrants: allGranted,
      versionOutput: (bin: string) => {
        asked.push(bin);
        return Promise.resolve(output);
      },
    },
  };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  return (await assertRejects(() => p, DenoToolchainRequiredError)).message;
}

Deno.test("packaged toolchain: the variable is trimmed and resolved; empty is unset", () => {
  assertEquals(packagedToolchainDir(envOf({})), null);
  assertEquals(packagedToolchainDir(envOf({ [PACKAGED_TOOLCHAIN_ENV]: "  " })), null);
  assertEquals(
    packagedToolchainDir(envOf({ [PACKAGED_TOOLCHAIN_ENV]: " /nix/store/x-deno/libexec " })),
    resolve("/nix/store/x-deno/libexec"),
  );
});

Deno.test("packaged toolchain: the pinned version runs with no download, hash or warning", async () => {
  const dir = await packagedDir();
  const cache = await Deno.makeTempDir();
  try {
    const { asked, opts } = options(dir, cache, denextOutput(VERSION));
    const choice = await resolveDenoToolchain(opts);
    assertEquals(choice, { kind: "toolchain", deno: join(dir, "deno"), version: VERSION });
    assertEquals(asked, [join(dir, "deno")]);
    // Nothing was downloaded into (or created in) the cache.
    assertEquals([...Deno.readDirSync(cache)], []);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(cache, { recursive: true });
  }
});

Deno.test("packaged toolchain: a broken package refuses with the fix", async () => {
  const dir = await packagedDir();
  const cache = await Deno.makeTempDir();
  try {
    const other = await refusal(
      resolveDenoToolchain(options(dir, cache, denextOutput("9.9.8-denext.1")).opts),
    );
    assertStringIncludes(other, "is denext's Deno 9.9.8-denext.1, and this denext runs 9.9.9");
    assertStringIncludes(other, `unset ${PACKAGED_TOOLCHAIN_ENV}`);
    const stock = await refusal(
      resolveDenoToolchain(options(dir, cache, "deno 2.9.8 (release)\n").opts),
    );
    assertStringIncludes(stock, "stock Deno 2.9.8, not denext's");
    // An unpatched Linux binary on NixOS: no loader, so `--version` fails.
    const dead = await refusal(resolveDenoToolchain(options(dir, cache, null).opts));
    assertStringIncludes(dead, "does not run");
    assertStringIncludes(dead, "Upgrade or reinstall the package");
    const empty = await Deno.makeTempDir();
    const none = await refusal(
      resolveDenoToolchain(options(empty, cache, denextOutput(VERSION)).opts),
    );
    assertStringIncludes(none, "holds no Deno toolchain");
    await Deno.remove(empty);
    const unpinned = await refusal(resolveDenoToolchain({
      ...options(dir, cache, denextOutput(VERSION)).opts,
      pin: { schema: 1, version: null, targets: {} },
    }));
    assertStringIncludes(unpinned, "pins no Deno toolchain");
    assertEquals([...Deno.readDirSync(cache)], []);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(cache, { recursive: true });
  }
});

Deno.test("packaged toolchain: an explicit DENEXT_DENO wins; a process without --allow-run refuses", async () => {
  const dir = await packagedDir();
  const cache = await Deno.makeTempDir();
  try {
    const stock = options(dir, cache, denextOutput(VERSION), { DENEXT_DENO: "stock" });
    assertEquals((await resolveDenoToolchain(stock.opts)).kind, "stock");
    const own = join(dir, "deno");
    const path = options(dir, cache, denextOutput(VERSION), { DENEXT_DENO: own });
    const chosen = await resolveDenoToolchain(path.opts);
    assert(chosen.kind === "toolchain");
    assertEquals(chosen.version, "path");
    const { asked, opts } = options(dir, cache, denextOutput(VERSION));
    const scoped = await resolveDenoToolchain({
      ...opts,
      missingGrants: () => Promise.resolve(["--allow-run"]),
    });
    assert(scoped.kind === "stock" && scoped.refusal);
    assertStringIncludes(scoped.refusal, "--allow-run");
    assertEquals(asked, [], "nothing was run");
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(cache, { recursive: true });
  }
});

Deno.test("packaged toolchain: status, esbuild and TypeScript come from the package's directory", async () => {
  const full = await packagedDir(true);
  const bare = await packagedDir();
  try {
    const q = (dir: string) => ({
      env: envOf({ [PACKAGED_TOOLCHAIN_ENV]: dir }),
      pin: PIN,
      target: TARGET,
      os: "linux",
      running: { deno: "2.9.8" },
      standalone: true,
    });
    const status = await denoToolchainStatus(q(full));
    assertEquals([status.mode, status.state, status.ok], ["pinned", "cached", true]);
    assertEquals(status.path, join(full, "deno"));
    assertStringIncludes(status.detail, `packaged at ${full}`);
    assertEquals(status.esbuild.path, join(full, "esbuild"));
    assertEquals(status.esbuild.state, "ok");
    assertEquals(status.tsgo.path, join(full, "typescript-check", "tsc"));
    assertEquals((await toolchainTsgoLsp(q(full))).state, "none");
    // A package without them: the npm esbuild and in-process TypeScript run.
    assertEquals((await toolchainEsbuild(q(bare))).state, "none");
    assertEquals((await toolchainTsgo(q(bare))).state, "none");
    const gone = await denoToolchainStatus(q(join(full, "missing")));
    assertEquals([gone.state, gone.ok], ["invalid", false]);
    assertStringIncludes(gone.detail, "NOT FOUND");
  } finally {
    await Deno.remove(full, { recursive: true });
    await Deno.remove(bare, { recursive: true });
  }
});

Deno.test("packaged toolchain: checkPackagedToolchain returns the binary it checked", async () => {
  const dir = await packagedDir();
  try {
    const deno = await checkPackagedToolchain(
      dir,
      VERSION,
      () => Promise.resolve(denextOutput(VERSION)),
      "linux",
    );
    assertEquals(deno, join(dir, "deno"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

/** A cache root holding a revoked-runtimes list signed by a fresh test key, and its keys file. */
async function signedList(revoked: RuntimeRevocation[]): Promise<{ root: string; keys: string }> {
  const root = await Deno.makeTempDir({ prefix: "denext-packaged-revoke-" });
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pub = toBase64(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
  const keys = join(root, "test-keys.json");
  await Deno.writeTextFile(keys, JSON.stringify([pub]));
  const list = freshRevocationList(revoked, new Date());
  await Deno.writeTextFile(
    join(root, "revocations.json"),
    JSON.stringify(await signRevocationList(list, pair.privateKey)),
  );
  await Deno.writeTextFile(
    join(root, "revocations.state.json"),
    JSON.stringify({
      schema: 1,
      keys: await revocationKeySetId([pub]),
      sequence: list.sequence,
      fetchedAt: Date.now(),
    }),
  );
  return { root, keys };
}

const noFetch: typeof fetch = () => Promise.reject(new Error("must not fetch"));

Deno.test("packaged toolchain: a revoked packaged version runs, with a warning naming the upgrade", async () => {
  const dir = await packagedDir();
  const project = await Deno.makeTempDir();
  const revoked = await signedList([{
    component: "cli",
    version: VERSION,
    targets: ["x86_64-unknown-linux-gnu"],
    reason: "crashes on start",
    fixedIn: "denext 9.9.10",
  }]);
  const clean = await signedList([]);
  try {
    const resolveWith = (list: { root: string; keys: string }, vars = {}) => {
      const { opts } = options(dir, list.root, denextOutput(VERSION), {
        [REVOCATION_KEYS_FILE_ENV]: list.keys,
        ...vars,
      });
      return resolveDenoToolchain({
        ...opts,
        projectDir: project,
        revocations: { mode: "cache-only", fetch: noFetch },
      });
    };
    const hit = await resolveWith(revoked);
    assert(hit.kind === "toolchain" && hit.warning);
    assertEquals([hit.deno, hit.version], [join(dir, "deno"), VERSION]);
    assertEquals(hit.revocation?.revoked, true);
    assertStringIncludes(hit.warning, `packaged Deno toolchain ${VERSION} is revoked`);
    assertStringIncludes(hit.warning, "crashes on start");
    assertStringIncludes(hit.warning, `(\`${cliUpgradeCommand()}\`)`);
    assertStringIncludes(hit.warning, "fixed in denext 9.9.10");
    // A parent process said it already: the child stays quiet, the status still says revoked.
    const told = await resolveWith(revoked, { [REVOCATION_NOTICED_ENV]: "1" });
    assert(told.kind === "toolchain");
    assertEquals([told.warning, told.revocation?.revoked], [undefined, true]);
    const fine = await resolveWith(clean);
    assert(fine.kind === "toolchain");
    assertEquals([fine.warning, fine.revocation?.revoked], [undefined, false]);
  } finally {
    for (const d of [dir, project, revoked.root, clean.root]) {
      await Deno.remove(d, { recursive: true });
    }
  }
});

const PACKAGED = "3.0.0-denext.40";
const PIN40: DenoToolchainPin = { ...PIN, version: PACKAGED };
const lock = (version: string) => ({ version, integrity: `sha256-${"a".repeat(64)}` });

Deno.test("packaged toolchain: a runtime selection naming another version is ignored, with a notice", async () => {
  const dir = await packagedDir();
  const cache = await Deno.makeTempDir();
  const project = await Deno.makeTempDir();
  const plain = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      join(project, "deno.json"),
      JSON.stringify({ denext: { runtime: lock("3.0.0-denext.38") } }),
    );
    await Deno.writeTextFile(join(plain, "deno.json"), "{}");
    const warningOf = async (projectDir: string, vars: Record<string, string> = {}) => {
      const { opts } = options(dir, cache, denextOutput(PACKAGED), vars);
      const choice = await resolveDenoToolchain({ ...opts, pin: PIN40, projectDir });
      assert(choice.kind === "toolchain");
      assertEquals(choice.version, PACKAGED);
      return choice.warning;
    };
    const pinned = await warningOf(project);
    assertStringIncludes(pinned ?? "", "the runtime pin 3.0.0-denext.38 in");
    assertStringIncludes(pinned ?? "", `packaged Deno toolchain ${PACKAGED} runs instead`);
    // DENEXT_RUNTIME decides before the project pin; `bundled` or the same version selects nothing.
    const env = await warningOf(project, { DENEXT_RUNTIME: "3.0.0-denext.37" });
    assertStringIncludes(env ?? "", "DENEXT_RUNTIME=3.0.0-denext.37 is ignored");
    assertEquals(await warningOf(plain, { DENEXT_RUNTIME: "bundled" }), undefined);
    assertEquals(await warningOf(plain, { DENEXT_RUNTIME: PACKAGED }), undefined);
    assertEquals(await warningOf(plain), undefined);
    // A held user default (`denext runtime use`) is ignored too; an older unheld one decides nothing.
    const writeDefault = (version: string, held: boolean) =>
      Deno.writeTextFile(
        join(cache, "default.json"),
        JSON.stringify({ schema: 1, ...lock(version), held }),
      );
    await writeDefault("3.0.0-denext.36", true);
    assertStringIncludes(await warningOf(plain) ?? "", "your default runtime 3.0.0-denext.36");
    await writeDefault("3.0.0-denext.36", false);
    assertEquals(await warningOf(plain), undefined);
  } finally {
    for (const d of [dir, cache, project, plain]) await Deno.remove(d, { recursive: true });
  }
});

Deno.test("packaged toolchain: the ignored-selection notice is said once per process", async () => {
  const dir = await packagedDir();
  const cache = await Deno.makeTempDir();
  const plain = await Deno.makeTempDir();
  const saved = [PACKAGED_TOOLCHAIN_ENV, "DENEXT_RUNTIME"].map((k) => [k, Deno.env.get(k)]);
  try {
    await Deno.writeTextFile(join(plain, "deno.json"), "{}");
    // The process's own environment (no `env` seam): what the CLI resolves with.
    Deno.env.set(PACKAGED_TOOLCHAIN_ENV, dir);
    Deno.env.set("DENEXT_RUNTIME", "3.0.0-denext.35");
    const { opts } = options(dir, cache, denextOutput(PACKAGED));
    const { env: _seam, ...processOpts } = opts;
    const resolveOnce = () =>
      resolveDenoToolchain({ ...processOpts, pin: PIN40, projectDir: plain });
    const first = await resolveOnce();
    assert(first.kind === "toolchain");
    assertStringIncludes(first.warning ?? "", "DENEXT_RUNTIME=3.0.0-denext.35 is ignored");
    const second = await resolveOnce();
    assert(second.kind === "toolchain");
    assertEquals(second.warning, undefined);
  } finally {
    for (const [k, v] of saved) v === undefined ? Deno.env.delete(k!) : Deno.env.set(k!, v);
    for (const d of [dir, cache, plain]) await Deno.remove(d, { recursive: true });
  }
});
