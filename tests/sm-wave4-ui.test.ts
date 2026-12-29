// Wave 4 state-machine regressions for `src/ui/**` (U1–U5):
// - U1: DevProcessState with per-project AbortController cancelling pollDevInfo & clearing logs
// - U2: HandshakeState (`unclaimed | minting | claimed`) closing single-use `?t=` TOCTOU race
// - U3: `inFlight` keyed by base + epoch in config-cron & commands so stale runs never stamp cache
// - U4: PanelPhase in UI_JS (SSE refresh guards, streamInto cancel on nav, popstate guard, per-input cron preview)
// - U5: commands `streamRun` forwards `ctx.signal`, `sseProcess` preserves exit frame at cap,
//       `runDeno` cleans up child on `writeStdin` failure & stops `DocumentWatch` on throw.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import type { SseClients } from "../src/build/sse.ts";
import { devPanel } from "../packages/ui/features/dev.ts";
import { clearDevLog, devLogText, recordDevLine } from "../packages/ui/dev-log.ts";
import { createUiSession, handshake } from "../packages/ui/security.ts";
import { commandsPanel, listCommands, setCommandRunner } from "../packages/ui/features/commands.ts";
import { sseProcess } from "../packages/ui/events.ts";
import { runDeno } from "../src/cli/proc.ts";
import { UI_JS } from "../packages/ui/client.ts";
import type { UiContext } from "../packages/ui/html.ts";
import { waitFor } from "./helpers/wait-for.ts";

function recorder(): { events: SseClients; seen: Record<string, unknown>[] } {
  const seen: Record<string, unknown>[] = [];
  const decoder = new TextDecoder();
  const controller = {
    enqueue(chunk: Uint8Array) {
      const text = decoder.decode(chunk);
      const m = /^data: (.*)\n\n$/s.exec(text);
      if (m) seen.push(JSON.parse(m[1]));
    },
  } as unknown as ReadableStreamDefaultController<Uint8Array>;
  return { events: new Set([controller]), seen };
}

function devCtx(
  dir: string,
  events: SseClients,
  init: { op?: string; signal?: AbortSignal } = {},
): UiContext {
  const form = init.op === undefined ? undefined : new FormData();
  if (init.op !== undefined) form?.set("op", init.op);
  return {
    dir,
    url: new URL("http://127.0.0.1:5177/dev"),
    method: form ? "POST" : "GET",
    readOnly: false,
    csrf: "csrf",
    json: false,
    fragment: false,
    form,
    events,
    signal: init.signal,
  };
}

// ── U1: DevProcessState & pollDevInfo cancellation ──────────────────────────

Deno.test("U1: failed dev spawn cancels pollDevInfo immediately with zero timer leak", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_sm_w4_u1_" });
  const { events, seen } = recorder();
  const prevBin = Deno.env.get("DENO_BIN");
  Deno.env.set("DENO_BIN", join(dir, "missing-deno-binary"));
  try {
    // Seed stale log from a previous run; starting a new server clears it first.
    recordDevLine(dir, "stale-previous-line");
    const res = await devPanel(
      new Request("http://127.0.0.1/dev"),
      devCtx(dir, events, { op: "dev" }),
    );
    assertEquals(res.status, 200);
    await res.body?.cancel();
    await waitFor(() => seen.some((e) => e.type === "dev-output"), {
      timeoutMs: 5_000,
      intervalMs: 20,
      label: "dev spawn failure output",
    });
    assert(!devLogText(dir).includes("stale-previous-line"), "fresh start cleared old log");
    assertStringIncludes(devLogText(dir), "denext dev failed: ");

    // Write dev.json after failure: pollDevInfo was already aborted so no bogus dev-ready fires,
    // and Deno's sanitizer confirms no 30s timer leaked.
    await Deno.mkdir(join(dir, ".denext"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, ".denext", "dev.json"),
      JSON.stringify({ origin: "http://127.0.0.1:9", pid: 2147483646 }),
    );
    await new Promise((r) => setTimeout(r, 80));
    assertEquals(seen.some((e) => e.type === "dev-ready"), false);

    // Stopping a stale dev.json clears the failed run's log.
    const stopRes = await devPanel(
      new Request("http://127.0.0.1/dev"),
      devCtx(dir, events, { op: "stop" }),
    );
    await stopRes.body?.cancel();
    assertEquals(devLogText(dir), "");
  } finally {
    if (prevBin === undefined) Deno.env.delete("DENO_BIN");
    else Deno.env.set("DENO_BIN", prevBin);
    clearDevLog(dir);
    await Deno.remove(dir, { recursive: true });
  }
});

// ── U2: HandshakeState closes single-use ?t= TOCTOU race ────────────────────

Deno.test("U2: concurrent ?t= handshakes allow exactly one caller to mint the cookie", async () => {
  const session = await createUiSession();
  const url = new URL(`http://127.0.0.1:5177/?t=${session.token}`);

  // Fire 8 concurrent handshake requests before `deriveCsrf` resolves for the first one.
  const responses = await Promise.all(
    Array.from({ length: 8 }, () => handshake(new Request(url), url, session)),
  );
  const redirects = responses.filter((r) => r?.status === 302);
  const rejected = responses.filter((r) => r?.status === 401);
  assertEquals(redirects.length, 1, "exactly one caller wins the single-use launch token");
  assertEquals(rejected.length, 7, "all racing callers are refused with 401");
  assertEquals(session.handshake?.phase, "claimed");

  // Re-opening ?t= WITH the minted cookie succeeds; WITHOUT it fails.
  const setCookie = redirects[0]!.headers.get("set-cookie")!.split(";")[0];
  const ownReplay = await handshake(
    new Request(url, { headers: { cookie: setCookie } }),
    url,
    session,
  );
  assertEquals(ownReplay?.status, 302);
  const stolenReplay = await handshake(new Request(url), url, session);
  assertEquals(stolenReplay?.status, 401);

  for (const r of [...responses, ownReplay, stolenReplay]) await r?.body?.cancel();
});

// ── U3: epoch & key isolation on in-flight discovery ────────────────────────

Deno.test("U3: commands listCommands invalidates in-flight discovery across epoch changes", async () => {
  const dir = `/tmp/denext-sm-w4-u3-${crypto.randomUUID()}`;
  const gate1 = Promise.withResolvers<void>();
  let calls1 = 0;
  let calls2 = 0;

  const emitJson = (onLine: ((l: string) => void) | undefined, value: unknown): void => {
    for (const line of JSON.stringify(value, null, 2).split("\n")) onLine?.(line);
  };

  const prev = setCommandRunner(async (_argv, opts) => {
    calls1++;
    await gate1.promise;
    emitJson(opts.onLine, {
      core: [{
        name: "old",
        source: "core",
        summary: "old",
        flags: [],
        positionals: [],
        runnable: false,
      }],
    });
    return 0;
  });

  try {
    const p1 = listCommands(dir, false);
    // Swap runner while p1 is still in flight — bumps epoch and invalidates cache & inFlight.
    setCommandRunner((_argv, opts) => {
      calls2++;
      emitJson(opts.onLine, {
        core: [{
          name: "fresh",
          source: "core",
          summary: "fresh",
          flags: [],
          positionals: [],
          runnable: false,
        }],
      });
      return Promise.resolve(0);
    });

    const fresh1 = await listCommands(dir, false);
    assertEquals(fresh1.commands[0]?.name, "fresh");
    assertEquals(calls1, 1);
    assertEquals(calls2, 1);

    // Now release the stale discovery p1; it must NOT overwrite the fresh cache entry.
    gate1.resolve();
    const stale = await p1;
    assertEquals(stale.commands[0]?.name, "old");

    const after = await listCommands(dir, false);
    assertEquals(after.commands[0]?.name, "fresh", "stale discovery did not poison cache");
    assertEquals(calls2, 1, "fresh cache entry remained intact");
  } finally {
    setCommandRunner(prev);
  }
});

// ── U4: PanelPhase invariants in UI_JS ──────────────────────────────────────

Deno.test("U4: UI_JS enforces PanelPhase guards for SSE refresh, stream cancel, popstate, and per-input cron preview", () => {
  // Verify the emitted client script contains valid JS syntax and all U4 state-machine guards.
  new Function(UI_JS);
  assertStringIncludes(UI_JS, 'let panelPhase = "idle"');
  assertStringIncludes(UI_JS, "function cancelStream()");
  assertStringIncludes(
    UI_JS,
    'if (dirtyForm() || panelPhase === "navigating" || panelPhase === "streaming") return;',
  );
  assertStringIncludes(
    UI_JS,
    'if (!response.ok || seq !== showSeq || dirtyForm() || panelPhase === "streaming") return;',
  );
  assertStringIncludes(UI_JS, "const previewState = new WeakMap();");
  assertStringIncludes(UI_JS, 'globalThis.addEventListener("popstate"');
  assertStringIncludes(UI_JS, 'history.pushState(null, "", currentHref)');
});

// ── U5: streamRun signal, sseProcess exit frame at cap, runDeno cleanup ─────

Deno.test("U5: commands streamRun forwards ctx.signal to the spawned runner", async () => {
  const dir = `/tmp/denext-sm-w4-u5-cmd-${crypto.randomUUID()}`;
  const ac = new AbortController();
  let runSignal: AbortSignal | undefined;
  const runGate = Promise.withResolvers<void>();

  const prev = setCommandRunner(async (argv, opts) => {
    if (argv.includes("commands")) {
      for (
        const line of JSON.stringify(
          {
            project: [{
              name: "deploy-check",
              source: "project",
              summary: "test verb",
              flags: [],
              positionals: [],
              runnable: true,
            }],
          },
          null,
          2,
        ).split("\n")
      ) opts.onLine?.(line);
      return 0;
    }
    runSignal = opts.signal;
    opts.signal?.addEventListener("abort", () => runGate.resolve(), { once: true });
    await runGate.promise;
    return 0;
  });

  try {
    const form = new FormData();
    form.set("verb", "deploy-check");
    const res = await commandsPanel(new Request("http://127.0.0.1/commands", { method: "POST" }), {
      dir,
      url: new URL("http://127.0.0.1/commands"),
      method: "POST",
      readOnly: false,
      csrf: "csrf",
      json: false,
      fragment: true,
      form,
      events: new Set(),
      signal: ac.signal,
    });
    assertEquals(res.headers.get("content-type"), "text/event-stream");
    await waitFor(() => runSignal !== undefined, { timeoutMs: 2_000, intervalMs: 10 });
    assertEquals(runSignal!.aborted, false);
    ac.abort();
    await waitFor(() => runSignal!.aborted, { timeoutMs: 2_000, intervalMs: 10 });
    assert(runSignal!.aborted, "ctx.signal abort reached the streamed command runner");
    await res.body?.cancel().catch(() => {});
  } finally {
    runGate.resolve();
    setCommandRunner(prev);
  }
});

Deno.test("U5: sseProcess preserves exit frame when child emits exactly MAX_PENDING_FRAMES (256) lines", async () => {
  const res = sseProcess((line) => {
    for (let i = 0; i < 256; i++) line(`line-${i}`);
    return Promise.resolve(0);
  });
  const text = await res.text();
  assertStringIncludes(text, "data: line-0\n\n");
  assertStringIncludes(text, "data: line-255\n\n");
  assertStringIncludes(text, "data: — exited 0\n\n");
});

Deno.test("U5: runDeno cleans up child & pipes if writeStdin fails and stops DocumentWatch on onLine throw", async () => {
  // 1) Child exits immediately without reading stdin; writing a large payload triggers broken pipe
  //    or completes cleanly — either way zero child/pipe/timer leaks under Deno sanitizers.
  const huge = "x".repeat(4 * 1024 * 1024);
  try {
    await runDeno(["eval", "Deno.exit(0)"], { cwd: Deno.cwd(), stdin: huge });
  } catch {
    // Broken pipe on writeStdin is expected; child must have been killed & awaited cleanly.
  }

  // 2) onLine throws while jsonDocument DocumentWatch timer is armed — timer must be stopped in finally.
  await assertRejects(
    () =>
      runDeno(["eval", "console.log('{\"ok\":true}');"], {
        cwd: Deno.cwd(),
        jsonDocument: { graceMs: 30_000 },
        onLine() {
          throw new Error("boom-from-onLine");
        },
      }),
    Error,
    "boom-from-onLine",
  );
});
