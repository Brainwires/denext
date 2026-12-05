// The re-run of a published CLI under the project's deno.json when a `deno install -g` shim started
// it with the shim's own `--config`: every early return, then the re-exec with the project's
// config and the module-gate marker. Every process seam is stubbed.

import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { maybeReexecForProjectConfig, type ProjectConfigReexecDeps } from "../src/cli/run-verb.ts";

/** One re-exec the decision asked for. */
interface Reexec {
  configPath: string;
  activeEnv: string;
  cleanup: unknown;
  limits: unknown;
  unstable: readonly string[];
}

/**
 * A shim's config (`<root>/bin/.denext/deno.json`) and a project with its own deno.json, which
 * turns on one unstable feature (forwarded to the child).
 */
async function fixture(): Promise<{ root: string; shim: string; app: string; cfg: string }> {
  const root = await Deno.makeTempDir();
  const shim = join(root, "bin", ".denext", "deno.json");
  const app = join(root, "app");
  const cfg = join(app, "deno.json");
  await Deno.mkdir(join(root, "bin", ".denext"), { recursive: true });
  await Deno.mkdir(app, { recursive: true });
  await Deno.writeTextFile(shim, "{}");
  await Deno.writeTextFile(cfg, '{"unstable":["kv"]}');
  return { root, shim, app, cfg };
}

/** Run the decision with the given seams; every seam not given is a non-re-exec default. */
async function decide(
  dir: string,
  opts: {
    env?: Record<string, string>;
    standalone?: boolean;
    fromCheckout?: boolean;
    argv?: string[] | null;
  },
): Promise<{ stopped: boolean; reexecs: Reexec[]; asked: string[] }> {
  const reexecs: Reexec[] = [];
  const asked: string[] = [];
  const deps: ProjectConfigReexecDeps = {
    env: (name) => opts.env?.[name],
    standalone: () => {
      asked.push("standalone");
      return opts.standalone ?? false;
    },
    fromCheckout: () => {
      asked.push("fromCheckout");
      return opts.fromCheckout ?? false;
    },
    commandLine: () => {
      asked.push("commandLine");
      return Promise.resolve(opts.argv ?? null);
    },
    reexec: (configPath, activeEnv, cleanup, limits, unstable) => {
      reexecs.push({ configPath, activeEnv, cleanup, limits, unstable });
      return Promise.resolve(true);
    },
  };
  const stopped = await maybeReexecForProjectConfig(
    dir,
    { flags: ["--max-memory=1"], env: {} },
    deps,
  );
  return { stopped, reexecs, asked };
}

const JSR = "jsr:@denext/denext@4.25.0/cli";

Deno.test("a re-exec'd child (module or CSS marker set) never re-runs again", async () => {
  const { root, shim, app } = await fixture();
  try {
    const argv = ["/bin/deno", "run", "-A", "--config", shim, JSR, "start"];
    for (const marker of ["DENEXT_MODULE_ACTIVE", "DENEXT_CSS_ACTIVE"]) {
      const r = await decide(app, { env: { [marker]: "1" }, argv });
      assertEquals(r.stopped, false, marker);
      assertEquals(r.reexecs, [], marker);
      // The loop-breaker comes first: nothing else is asked of the process.
      assertEquals(r.asked, [], marker);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a compiled binary or a source checkout's CLI is never a shim's: no re-run", async () => {
  const { root, shim, app } = await fixture();
  try {
    const argv = ["/bin/deno", "run", "-A", "--config", shim, JSR, "start"];
    const binary = await decide(app, { standalone: true, argv });
    assertEquals(binary.stopped, false);
    assertEquals(binary.reexecs, []);
    // A binary never asks whether it runs from a checkout, nor reads its command line.
    assertEquals(binary.asked, ["standalone"]);

    const checkout = await decide(app, { fromCheckout: true, argv });
    assertEquals(checkout.stopped, false);
    assertEquals(checkout.reexecs, []);
    assertEquals(checkout.asked, ["standalone", "fromCheckout"]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("no shim config on the command line (or none readable): no re-run", async () => {
  const { root, cfg, app } = await fixture();
  try {
    for (
      const argv of [
        null, // the command line could not be read
        ["/bin/deno", "run", "-A", JSR, "start"], // no --config
        ["/bin/deno", "run", "-A", "--config", cfg, JSR], // already the project's own
        ["/bin/deno", "run", "--no-config", JSR],
      ]
    ) {
      const r = await decide(app, { argv });
      assertEquals(r.stopped, false, String(argv));
      assertEquals(r.reexecs, [], String(argv));
      assertEquals(r.asked, ["standalone", "fromCheckout", "commandLine"], String(argv));
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a shim-started CLI re-runs under the project's deno.json with the module marker", async () => {
  const { root, shim, app, cfg } = await fixture();
  try {
    const r = await decide(app, {
      argv: ["/bin/deno", "run", "-A", "--config", shim, JSR, "start"],
    });
    assertEquals(r.stopped, true);
    assertEquals(r.reexecs, [{
      configPath: cfg,
      activeEnv: "DENEXT_MODULE_ACTIVE",
      cleanup: undefined,
      limits: { flags: ["--max-memory=1"], env: {} },
      unstable: ["--unstable-kv"],
    }]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
