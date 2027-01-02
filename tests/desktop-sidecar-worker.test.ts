// Unit and real-Worker integration tests for desktop sidecar worker mode
// (`run: { module, mode: "worker" }`, `src/desktop/sidecar-worker.ts`):
// definition validation, scoped Deno worker permission mapping, worker-side bootstrap/lifecycle
// helpers, real in-process module Worker spawning with bootstrap delivery, readiness, error
// propagation, graceful stop + timeout fallback termination, and full `createSidecarHost`
// integration — all with Deno's op/resource sanitizers enabled.

import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join, toFileUrl } from "@std/path";
import { waitFor } from "./helpers/wait-for.ts";
import { validateDenextConfig } from "../src/server/config-validate.ts";
import { addDesktopSidecar } from "../src/build/desktop-sidecar-add.ts";
import { type SidecarDefinition, sidecarDefinitionError } from "@denext/desktop/sidecar";
import { createSidecarHost } from "@denext/desktop/sidecar-host";
import {
  buildWorkerPermissions,
  inProcessWorkerSidecarLauncher,
  launchWorkerSidecar,
  onWorkerSidecarBootstrap,
  onWorkerSidecarStop,
  readWorkerSidecarBootstrap,
  SIDECAR_BOOTSTRAP_MESSAGE_TYPE,
  SIDECAR_ERROR_MESSAGE_TYPE,
  SIDECAR_LOG_MESSAGE_TYPE,
  SIDECAR_READY_MESSAGE_TYPE,
  SIDECAR_STOP_MESSAGE_TYPE,
  SIDECAR_STOPPED_MESSAGE_TYPE,
  type WorkerMessageTarget,
  type WorkerSidecarBootstrap,
} from "@denext/desktop/sidecar-worker";

/** Absolute file URL to `src/desktop/sidecar-worker.ts` so temp worker scripts can import it. */
const SIDECAR_WORKER_MODULE_URL = new URL("../src/desktop/sidecar-worker.ts", import.meta.url).href;

/** Poll until `predicate` is true or the CI/coverage-scaled `timeoutMs` elapses. */
function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  return waitFor(predicate, { timeoutMs, label: "worker sidecar condition" });
}

/** Write a temporary worker module into a fresh temp dir and return `{ dir, file, url }`. */
async function writeTempWorker(
  source: string,
  fileName = "worker-sidecar.ts",
): Promise<{ dir: string; file: string; url: string }> {
  const dir = await Deno.makeTempDir({ prefix: "denext-sidecar-worker-" });
  const file = join(dir, fileName);
  await Deno.writeTextFile(file, source);
  return { dir, file, url: toFileUrl(file).href };
}

/** Create an in-memory `WorkerMessageTarget` for unit testing worker-side helpers. */
function makeFakeWorkerTarget() {
  const listeners = new Set<(event: MessageEvent) => void>();
  const posted: unknown[] = [];
  const target: WorkerMessageTarget = {
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
    postMessage: (msg) => void posted.push(msg),
  };
  return {
    target,
    posted,
    listenerCount: () => listeners.size,
    deliver: (data: unknown) => {
      for (const fn of [...listeners]) fn({ data } as MessageEvent);
    },
  };
}

// ── definition validation ────────────────────────────────────────────────────────────────────

Deno.test("sidecarDefinitionError: accepts run.mode 'worker' and 'process', rejects bad modes & conflicts", () => {
  assertEquals(
    sidecarDefinitionError({ name: "api", run: { module: "./server.ts", mode: "worker" } }),
    null,
  );
  assertEquals(
    sidecarDefinitionError({ name: "api", run: { module: "./server.ts", mode: "process" } }),
    null,
  );
  assertMatch(
    String(
      sidecarDefinitionError({ name: "api", run: { module: "./server.ts", mode: "thread" } }),
    ),
    /run\.mode must be "process" or "worker"/,
  );
  assertMatch(
    String(
      sidecarDefinitionError({ name: "bin", run: { exec: "./bin", mode: "worker" } }),
    ),
    /run\.mode is not an option of an exec sidecar/,
  );
  assertMatch(
    String(
      sidecarDefinitionError({
        name: "api",
        run: { module: "./server.ts", mode: "worker" },
        detached: true,
      }),
    ),
    /detached cannot be used with run\.mode: "worker"/,
  );
  assertMatch(
    String(
      sidecarDefinitionError({
        name: "api",
        run: { module: "./server.ts", mode: "worker", nodeModules: "./node_modules" },
      }),
    ),
    /run\.mode: "worker" cannot be combined with run\.nodeModules/,
  );
});

// ── permission mapping & WorkerOptions ───────────────────────────────────────────────────────

Deno.test("buildWorkerPermissions: maps undefined to 'inherit' and SidecarPermissions to scoped Deno grants", () => {
  assertEquals(buildWorkerPermissions(undefined), "inherit");
  assertEquals(
    buildWorkerPermissions(
      {
        read: ["/app/data"],
        write: ["/app/cache"],
        netConnect: ["api.example.com:443"],
        env: ["HOME", "MODE"],
        ffi: ["*"],
      },
      { port: 4321 },
    ),
    {
      read: ["/app/data"],
      write: ["/app/cache"],
      net: ["api.example.com:443", "127.0.0.1:4321"],
      env: ["HOME", "MODE"],
      run: false,
      ffi: true,
      sys: false,
    },
  );
  assertEquals(
    buildWorkerPermissions({ net: ["*"] }, { port: 4321 }),
    {
      read: false,
      write: false,
      net: true,
      env: false,
      run: false,
      ffi: false,
      sys: false,
    },
  );
  assertThrows(
    () => buildWorkerPermissions({ netListen: ["*"] }),
    Error,
    'permissions.netListen: ["*"]',
  );
});

Deno.test("inProcessWorkerSidecarLauncher: passes deno.permissions to Worker when scoped and handles fallback", async () => {
  const seenOptions: Array<{ url: string; options: WorkerOptions | undefined }> = [];
  const sentMessages: unknown[] = [];
  let terminated = 0;

  class FakeWorker {
    onmessage: ((e: MessageEvent) => void) | null = null;
    onerror: ((e: ErrorEvent) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    constructor(url: string | URL, options?: WorkerOptions) {
      seenOptions.push({ url: String(url), options });
    }
    postMessage(msg: unknown) {
      sentMessages.push(msg);
      if ((msg as { type?: string })?.type === SIDECAR_STOP_MESSAGE_TYPE) {
        queueMicrotask(() =>
          this.onmessage?.({
            data: { type: SIDECAR_STOPPED_MESSAGE_TYPE, code: 0 },
          } as MessageEvent)
        );
      }
    }
    terminate() {
      terminated++;
    }
  }

  const def: SidecarDefinition = {
    name: "scoped",
    run: { module: "./worker.ts", mode: "worker" },
    port: 4100,
    permissions: { read: ["/tmp"], env: ["API_KEY"] },
  };
  const inst = await launchWorkerSidecar({
    definition: def,
    entry: "file:///app/worker.ts",
    port: 4100,
    secrets: { TOKEN: "tok-123" },
    dataDir: "/tmp/data",
    cacheDir: "/tmp/cache",
    Worker: FakeWorker as unknown as typeof Worker,
  });

  assertEquals(seenOptions.length, 1);
  assertEquals(seenOptions[0].url, "file:///app/worker.ts");
  assertEquals(
    (seenOptions[0].options as { deno?: { permissions?: unknown } })?.deno?.permissions,
    {
      read: ["/tmp"],
      write: false,
      net: ["127.0.0.1:4100"],
      env: ["API_KEY"],
      run: false,
      ffi: false,
      sys: false,
    },
  );
  assertEquals((sentMessages[0] as { type: string }).type, SIDECAR_BOOTSTRAP_MESSAGE_TYPE);
  const bs = (sentMessages[0] as { bootstrap: WorkerSidecarBootstrap }).bootstrap;
  assertEquals(bs.name, "scoped");
  assertEquals(bs.port, 4100);
  assertEquals(bs.token, "tok-123");
  assertEquals(bs.appDirs, { dataDir: "/tmp/data", cacheDir: "/tmp/cache" });

  await inst.close(1000);
  assertEquals(await inst.exited, { code: 0 });
  assertEquals(terminated, 1);

  // Fail-closed by default: when Worker throws unstable-worker-options, the error is surfaced.
  let attempts = 0;
  class UnstableFlagFakeWorker extends FakeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      attempts++;
      if ((options as { deno?: unknown })?.deno) {
        throw new Error(
          "Unstable API 'Worker.deno.permissions'. The `--unstable-worker-options` flag must be provided.",
        );
      }
      super(url, options);
    }
  }
  await assertRejects(
    () =>
      launchWorkerSidecar({
        definition: def,
        entry: "file:///app/worker.ts",
        Worker: UnstableFlagFakeWorker as unknown as typeof Worker,
      }),
    Error,
    "unstable-worker-options",
  );
  assertEquals(attempts, 1);

  // Explicit strictPermissions: false opts into fallback with a stderr warning.
  const warnings: string[] = [];
  attempts = 0;
  const fallbackInst = await launchWorkerSidecar({
    definition: def,
    entry: "file:///app/worker.ts",
    strictPermissions: false,
    onLine: (_stream, line) => warnings.push(line),
    Worker: UnstableFlagFakeWorker as unknown as typeof Worker,
  });
  assertEquals(attempts, 2);
  assertMatch(warnings[0] ?? "", /unstable-worker-options/);
  await fallbackInst.close(1000);
});

// ── worker-side helpers (unit) ───────────────────────────────────────────────────────────────

Deno.test("readWorkerSidecarBootstrap: resolves on bootstrap message, ignores unrelated messages, and times out cleanly", async () => {
  const fake = makeFakeWorkerTarget();
  const promise = readWorkerSidecarBootstrap({ target: fake.target, timeoutMs: 2_000 });
  fake.deliver({ type: "unrelated" });
  const payload: WorkerSidecarBootstrap = {
    name: "helper",
    port: 5000,
    token: "secret-tok",
    bootstrap: { mode: "fast" },
    secrets: { TOKEN: "secret-tok" },
    env: { PORT: "5000" },
    args: ["--port", "5000"],
  };
  fake.deliver({ type: SIDECAR_BOOTSTRAP_MESSAGE_TYPE, bootstrap: payload });
  assertEquals(await promise, payload);
  assertEquals(fake.listenerCount(), 0);

  // Timeout when no bootstrap arrives.
  const quiet = makeFakeWorkerTarget();
  await assertRejects(
    () => readWorkerSidecarBootstrap({ target: quiet.target, timeoutMs: 20 }),
    Error,
    "worker sidecar bootstrap not received within 20 ms",
  );
  assertEquals(quiet.listenerCount(), 0);
});

Deno.test("onWorkerSidecarBootstrap: exposes control helpers and reports async handler failures", async () => {
  const fake = makeFakeWorkerTarget();
  const stops: number[] = [];
  const off = onWorkerSidecarBootstrap((bs, control) => {
    control.log(`boot:${bs.name}`);
    control.onStop((graceMs) => {
      stops.push(graceMs);
    });
    control.ready(bs.port);
  }, { target: fake.target });

  fake.deliver({
    type: SIDECAR_BOOTSTRAP_MESSAGE_TYPE,
    bootstrap: {
      name: "demo",
      port: 7070,
      bootstrap: null,
      secrets: {},
      env: {},
      args: [],
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(fake.posted, [
    { type: SIDECAR_LOG_MESSAGE_TYPE, stream: "stdout", line: "boot:demo" },
    { type: SIDECAR_READY_MESSAGE_TYPE, port: 7070 },
  ]);

  fake.deliver({ type: SIDECAR_STOP_MESSAGE_TYPE, graceMs: 1234 });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(stops, [1234]);
  assertEquals(fake.posted.at(-1), { type: SIDECAR_STOPPED_MESSAGE_TYPE, code: 0 });
  off();
  assertEquals(fake.listenerCount(), 0);

  // Rejected handler reports denext:sidecar-error.
  const failing = makeFakeWorkerTarget();
  const offFail = onWorkerSidecarBootstrap(() => Promise.reject(new Error("init failed")), {
    target: failing.target,
  });
  failing.deliver({
    type: SIDECAR_BOOTSTRAP_MESSAGE_TYPE,
    bootstrap: { name: "bad", bootstrap: null, secrets: {}, env: {}, args: [] },
  });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals((failing.posted[0] as { type: string }).type, SIDECAR_ERROR_MESSAGE_TYPE);
  assertMatch(String((failing.posted[0] as { message: string }).message), /init failed/);
  offFail();
});

// ── real in-process module Worker tests ──────────────────────────────────────────────────────

Deno.test("real worker sidecar: receives bootstrap via postMessage, signals ready, and stops cleanly via onWorkerSidecarBootstrap", async () => {
  const { dir, url } = await writeTempWorker(`
    import { onWorkerSidecarBootstrap } from ${JSON.stringify(SIDECAR_WORKER_MODULE_URL)};

    onWorkerSidecarBootstrap((bootstrap, control) => {
      control.log("bootstrap:" + JSON.stringify(bootstrap));
      control.onStop(async (graceMs) => {
        control.log("stopping:" + graceMs);
        await new Promise((r) => setTimeout(r, 10));
      });
      control.ready();
    });
  `);

  const lines: string[] = [];
  let readyCount = 0;
  try {
    const def: SidecarDefinition = {
      name: "inproc",
      run: { module: "./worker-sidecar.ts", mode: "worker" },
      args: ["--port", "{port}"],
      env: { CUSTOM: "yes" },
      port: 4321,
      ready: { signal: true },
    };
    const inst = await launchWorkerSidecar({
      definition: def,
      entry: url,
      port: 4321,
      bootstrap: { feature: "worker-mode" },
      secrets: { TOKEN: "per-launch-secret" },
      values: { mode: "worker" },
      dataDir: "/app/data",
      cacheDir: "/app/cache",
      onLine: (stream, line) => lines.push(`${stream}:${line}`),
      onReadySignal: () => {
        readyCount++;
      },
    });

    await until(() => readyCount === 1);
    const bootLine = lines.find((l) => l.startsWith("stdout:bootstrap:"));
    assert(bootLine !== undefined, `missing bootstrap log line: ${JSON.stringify(lines)}`);
    const received = JSON.parse(
      bootLine.slice("stdout:bootstrap:".length),
    ) as WorkerSidecarBootstrap;
    assertEquals(received, {
      name: "inproc",
      port: 4321,
      token: "per-launch-secret",
      bootstrap: { feature: "worker-mode" },
      secrets: { TOKEN: "per-launch-secret" },
      values: { mode: "worker" },
      env: { CUSTOM: "yes", PORT: "4321" },
      args: ["--port", "4321"],
      appDirs: { dataDir: "/app/data", cacheDir: "/app/cache" },
    });

    await inst.stop(2_000);
    assertEquals(await inst.exited, { code: 0 });
    assert(lines.includes("stdout:stopping:2000"), `expected stop log in ${JSON.stringify(lines)}`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("real worker sidecar: readWorkerSidecarBootstrap + signalWorkerSidecarReady + onWorkerSidecarStop + close()", async () => {
  const { dir, url } = await writeTempWorker(`
    import {
      onWorkerSidecarStop,
      readWorkerSidecarBootstrap,
      SIDECAR_LOG_MESSAGE_TYPE,
      signalWorkerSidecarReady,
    } from ${JSON.stringify(SIDECAR_WORKER_MODULE_URL)};

    const bootstrap = await readWorkerSidecarBootstrap();
    self.postMessage({ type: SIDECAR_LOG_MESSAGE_TYPE, stream: "stdout", line: "got:" + bootstrap.name + ":" + bootstrap.token });
    onWorkerSidecarStop(() => {
      self.postMessage({ type: SIDECAR_LOG_MESSAGE_TYPE, stream: "stdout", line: "bye" });
    });
    signalWorkerSidecarReady();
  `);

  const lines: string[] = [];
  let ready = false;
  try {
    const inst = await launchWorkerSidecar({
      definition: { name: "reader", run: { module: "./worker-sidecar.ts", mode: "worker" } },
      entry: url,
      secrets: { token: "abc-999" },
      onLine: (_s, l) => lines.push(l),
      onReadySignal: () => {
        ready = true;
      },
    });
    await until(() => ready);
    assert(lines.includes("got:reader:abc-999"));
    await inst.close(2_000);
    assertEquals(await inst.exited, { code: 0 });
    assert(lines.includes("bye"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("real worker sidecar: propagates explicit worker errors and uncaught throws cleanly", async () => {
  const { dir: errDir, url: errUrl } = await writeTempWorker(`
    import { onWorkerSidecarBootstrap } from ${JSON.stringify(SIDECAR_WORKER_MODULE_URL)};
    onWorkerSidecarBootstrap(async () => {
      throw new Error("explicit worker boom");
    });
  `);
  const { dir: uncaughtDir, url: uncaughtUrl } = await writeTempWorker(`
    throw new Error("uncaught top-level boom");
  `);
  try {
    const inst1 = await launchWorkerSidecar({
      definition: { name: "err1", run: { module: "./worker-sidecar.ts", mode: "worker" } },
      entry: errUrl,
    });
    const exit1 = await inst1.exited;
    assertMatch(String(exit1.error), /explicit worker boom/);

    const inst2 = await launchWorkerSidecar({
      definition: { name: "err2", run: { module: "./worker-sidecar.ts", mode: "worker" } },
      entry: uncaughtUrl,
    });
    const exit2 = await inst2.exited;
    assertMatch(String(exit2.error), /uncaught top-level boom/);
  } finally {
    await Deno.remove(errDir, { recursive: true });
    await Deno.remove(uncaughtDir, { recursive: true });
  }
});

Deno.test("real worker sidecar: stubborn worker ignoring stop is terminated after graceMs timeout fallback", async () => {
  const { dir, url } = await writeTempWorker(`
    import {
      readWorkerSidecarBootstrap,
      signalWorkerSidecarReady,
    } from ${JSON.stringify(SIDECAR_WORKER_MODULE_URL)};
    await readWorkerSidecarBootstrap();
    // Intentionally never listens for denext:sidecar-stop.
    signalWorkerSidecarReady();
  `);
  let ready = false;
  try {
    const inst = await launchWorkerSidecar({
      definition: { name: "stubborn", run: { module: "./worker-sidecar.ts", mode: "worker" } },
      entry: url,
      onReadySignal: () => {
        ready = true;
      },
    });
    await until(() => ready);
    const start = Date.now();
    await inst.stop(80);
    const elapsed = Date.now() - start;
    assertEquals(await inst.exited, { code: 0 });
    assert(elapsed >= 50, `expected grace timeout fallback to fire, elapsed=${elapsed}ms`);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("createSidecarHost: runs run: { module, mode: 'worker' } end-to-end with port, secrets, HTTP health check, and stopAll", async () => {
  const { dir } = await writeTempWorker(
    `
    import { onWorkerSidecarBootstrap } from ${JSON.stringify(SIDECAR_WORKER_MODULE_URL)};

    onWorkerSidecarBootstrap((bootstrap, control) => {
      const server = Deno.serve(
        { hostname: "127.0.0.1", port: bootstrap.port ?? 0, onListen: () => {} },
        (req) => {
          const url = new URL(req.url);
          if (url.pathname === "/health") {
            return Response.json({
              ok: true,
              name: bootstrap.name,
              port: bootstrap.port,
              token: bootstrap.token,
              appDirs: bootstrap.appDirs,
              env: bootstrap.env,
              args: bootstrap.args,
              bootstrap: bootstrap.bootstrap,
            });
          }
          return new Response("not found", { status: 404 });
        },
      );
      control.onStop(async () => {
        await server.shutdown();
      });
      control.ready(bootstrap.port);
    });
    `,
    "backend-worker.ts",
  );
  const dataDir = join(dir, "data");
  const cacheDir = join(dir, "cache");
  try {
    const host = await createSidecarHost({
      sidecars: [
        {
          name: "api",
          run: { module: "./backend-worker.ts", mode: "worker" },
          port: "auto",
          args: ["--listen", "{port}"],
          env: { APP_MODE: "desktop-worker" },
          secrets: { TOKEN: "$random" },
          expose: { token: "$secret:TOKEN" },
          bootstrap: { schemaVersion: 1 },
          ready: { signal: true, http: "/health", timeoutMs: 10_000, intervalMs: 25 },
          shutdown: { graceMs: 2_000 },
          logs: "none",
        },
      ],
      importMetaUrl: toFileUrl(join(dir, "desktop.ts")).href,
      dataDir,
      cacheDir,
    });

    host.startAll();
    const status = await host.handle("api").whenReady(10_000);
    assertEquals(status.state, "ready");
    assert(typeof status.port === "number");

    const info = host.handle("api").info;
    const res = await fetch(`http://127.0.0.1:${status.port}/health`);
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body, {
      ok: true,
      name: "api",
      port: status.port,
      token: info.values.token,
      appDirs: { dataDir, cacheDir },
      env: { APP_MODE: "desktop-worker", PORT: String(status.port) },
      args: ["--listen", String(status.port)],
      bootstrap: { schemaVersion: 1 },
    });

    await host.stopAll();
    assertEquals(host.handle("api").status.state, "stopped");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// Verify launcher helper is directly exported and returns a SidecarLauncher.
Deno.test("inProcessWorkerSidecarLauncher: returns a callable SidecarLauncher", () => {
  const launcher = inProcessWorkerSidecarLauncher({ entry: "file:///tmp/noop.ts" });
  assertEquals(typeof launcher, "function");
});

Deno.test("sidecar-worker: error paths, messageerror, postMessage/stop edge cases, and worker helpers", async () => {
  // 1. FakeWorker covering onmessageerror, non-object messages, stderr logs, postMessage/terminate throws, and double stop.
  class EdgeWorker {
    onmessage: ((e: MessageEvent) => void) | null = null;
    onerror: ((e: ErrorEvent) => void) | null = null;
    onmessageerror: (() => void) | null = null;
    readonly sent: unknown[] = [];
    throwOnPost = false;
    throwOnTerminate = false;
    constructor(_url: string | URL, _options?: WorkerOptions) {}
    postMessage(msg: unknown) {
      if (this.throwOnPost) throw "post failed";
      this.sent.push(msg);
    }
    terminate() {
      if (this.throwOnTerminate) throw new Error("already dead");
    }
  }

  let current!: EdgeWorker;
  class CapturingWorker extends EdgeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      current = this;
    }
  }

  const lines: string[] = [];
  const def: SidecarDefinition = {
    name: "edge",
    run: { module: "./w.ts", mode: "worker" },
  };
  const inst = await launchWorkerSidecar({
    definition: def,
    entry: "file:///app/w.ts",
    onLine: (stream, line) => lines.push(`${stream}:${line}`),
    Worker: CapturingWorker as unknown as typeof Worker,
  });
  current.onmessage?.({ data: null } as MessageEvent);
  current.onmessage?.({ data: "ignored" } as MessageEvent);
  current.onmessage?.({
    data: { type: SIDECAR_LOG_MESSAGE_TYPE, stream: "stderr", line: "warn!" },
  } as MessageEvent);
  inst.postMessage({ ping: true });
  assertEquals(current.sent.at(-1), { ping: true });
  current.throwOnTerminate = true;
  current.onmessageerror?.();
  assertEquals(await inst.exited, {
    error: "a message from the worker sidecar could not be read",
  });
  assertEquals(lines, ["stderr:warn!"]);
  // Already ended: stop() resolves cleanly and postMessage() is a no-op.
  await inst.stop(50);
  inst.postMessage({ ignored: true });
  assertEquals(current.sent.at(-1), { ping: true });

  // 2. Bootstrap postMessage throwing ends the instance with the formatted non-Error message.
  class ThrowOnBootWorker extends EdgeWorker {
    override postMessage(_msg: unknown) {
      throw "boot-post-boom";
    }
  }
  const bootFail = await launchWorkerSidecar({
    definition: def,
    entry: "file:///app/w.ts",
    Worker: ThrowOnBootWorker as unknown as typeof Worker,
  });
  assertEquals(await bootFail.exited, { error: "boot-post-boom" });

  // 3. Stop postMessage throwing ends cleanly with code 0.
  let stopWorker!: EdgeWorker;
  class ThrowOnStopWorker extends EdgeWorker {
    constructor(url: string | URL, options?: WorkerOptions) {
      super(url, options);
      stopWorker = this;
    }
  }
  const stopFail = await launchWorkerSidecar({
    definition: def,
    entry: "file:///app/w.ts",
    Worker: ThrowOnStopWorker as unknown as typeof Worker,
  });
  stopWorker.throwOnPost = true;
  await stopFail.stop(500);
  assertEquals(await stopFail.exited, { code: 0 });

  // 4. Worker-side helpers: onWorkerSidecarStop error/ignore/unsub, readWorkerSidecarBootstrap no-timeout,
  // and onWorkerSidecarBootstrap control.error/stopped/onStop-unsub/failing-stop.
  const stopTarget = makeFakeWorkerTarget();
  const unsubStop = onWorkerSidecarStop(() => Promise.reject("stop-boom"), stopTarget.target);
  stopTarget.deliver({ type: "other" });
  stopTarget.deliver({ type: SIDECAR_STOP_MESSAGE_TYPE });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(stopTarget.posted, [{ type: SIDECAR_ERROR_MESSAGE_TYPE, message: "stop-boom" }]);
  unsubStop();
  assertEquals(stopTarget.listenerCount(), 0);

  const noTimerTarget = makeFakeWorkerTarget();
  const bsPromise = readWorkerSidecarBootstrap({ target: noTimerTarget.target, timeoutMs: 0 });
  noTimerTarget.deliver({
    type: SIDECAR_BOOTSTRAP_MESSAGE_TYPE,
    bootstrap: { name: "nt", bootstrap: null, secrets: {}, env: {}, args: [] },
  });
  assertEquals((await bsPromise).name, "nt");

  const ctrlTarget = makeFakeWorkerTarget();
  const offCtrl = onWorkerSidecarBootstrap((_bs, control) => {
    const rm = control.onStop(() => {});
    rm();
    control.onStop(() => Promise.reject("cleanup-fail"));
    control.error("manual-err");
    control.stopped(2);
  }, { target: ctrlTarget.target });
  ctrlTarget.deliver({ type: "unrelated" });
  ctrlTarget.deliver({
    type: SIDECAR_BOOTSTRAP_MESSAGE_TYPE,
    bootstrap: { name: "c", bootstrap: null, secrets: {}, env: {}, args: [] },
  });
  await new Promise((r) => setTimeout(r, 10));
  ctrlTarget.deliver({ type: SIDECAR_STOP_MESSAGE_TYPE });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(ctrlTarget.posted, [
    { type: SIDECAR_ERROR_MESSAGE_TYPE, message: "manual-err" },
    { type: SIDECAR_STOPPED_MESSAGE_TYPE, code: 2 },
    { type: SIDECAR_ERROR_MESSAGE_TYPE, message: "cleanup-fail" },
    { type: SIDECAR_STOPPED_MESSAGE_TYPE, code: 1 },
  ]);
  offCtrl();
});

Deno.test("validateDenextConfig & addDesktopSidecar: accept and scaffold run.mode 'worker', reject invalid combos", async () => {
  validateDenextConfig({
    desktop: {
      sidecars: [{
        name: "indexer",
        run: { module: "./sidecar/indexer.ts", mode: "worker" },
        ready: { signal: true },
      }],
    },
  });

  assertThrows(
    () =>
      validateDenextConfig({
        desktop: {
          sidecars: [{
            name: "bad",
            run: { module: "./sidecar/bad.ts", mode: "thread" as "worker" },
          }],
        },
      }),
    Error,
    'run.mode must be "process" or "worker"',
  );

  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: "denext_add_worker_sidecar_" }));
  try {
    await Deno.writeTextFile(join(dir, "denext.config.ts"), "export default {};\n");
    const report = await addDesktopSidecar({
      dir,
      name: "indexer",
      entry: "./sidecar/indexer.ts",
      mode: "worker",
      ready: "/health",
    });
    assertEquals(report.sidecar.run, { module: "./sidecar/indexer.ts", mode: "worker" });
    assertStringIncludes(
      report.notes.join("\n"),
      'import { onWorkerSidecarBootstrap } from "denext/desktop/sidecar-worker"',
    );
    const written = await Deno.readTextFile(join(dir, "denext.config.ts"));
    assertStringIncludes(written, 'mode: "worker"');

    // Invalid combinations rejected before mutating config.
    await assertRejects(
      () =>
        addDesktopSidecar({
          dir,
          name: "bad-exec",
          exec: "./bin/server",
          mode: "worker",
        }),
      Error,
      "run.mode is not an option of an exec sidecar",
    );
    await assertRejects(
      () =>
        addDesktopSidecar({
          dir,
          name: "bad-detached",
          entry: "./sidecar/bg.ts",
          mode: "worker",
          detached: true,
        }),
      Error,
      'detached cannot be used with run.mode: "worker"',
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
