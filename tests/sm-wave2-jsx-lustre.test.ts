// Wave 2 regression tests for JSX SSR/PPR/Flight/Stream and Lustre state machines (J1-J9, L1-L2).

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { h } from "../src/jsx/jsx-runtime.ts";
import type { VNode } from "../src/jsx/types.ts";
import { createContext, ErrorBoundary, Suspense, use, useContext, useId } from "../mod.ts";
import { renderToString } from "../src/jsx/render-to-string.ts";
import { renderToReadableStream } from "../src/jsx/render-to-stream.ts";
import { renderToFlightStream } from "../src/jsx/render-to-flight-stream.ts";
import { type SettledBoundary, StreamBoundaries } from "../src/jsx/stream-boundaries.ts";
import { HoleQueue } from "../src/jsx/renderer-base.ts";
import { lustreServerKit, type LustreServerModules } from "../src/lustre/server-kit.ts";

Deno.test("J1: StreamBoundaries cancel() releases busy slot if caller throws before track()", async () => {
  const boundaries = new StreamBoundaries<SettledBoundary>();
  boundaries.open("b1", []);
  // Caller throws before calling boundaries.track("b1", promise): cancel must release `busy`
  // so quiet() resolves immediately instead of hanging forever.
  boundaries.cancel("b1");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settled = await Promise.race([
    boundaries.quiet().then(() => "quiet"),
    new Promise<string>((r) => (timer = setTimeout(() => r("hung"), 200))),
  ]).finally(() => clearTimeout(timer));
  assertEquals(settled, "quiet");
});

Deno.test("J2: renderToReadableStream maintains shellReady -> allReady invariant on abort", async () => {
  const ac = new AbortController();
  const never = new Promise<string>(() => {});
  function Slow(): VNode {
    use(never);
    return h("p", null, "never");
  }
  const stream = await renderToReadableStream(
    h("div", null, h(Suspense, { fallback: h("span", null, "loading") }, h(Slow, null))),
    { signal: ac.signal },
  );
  await stream.shellReady;
  ac.abort(new Error("client-abort"));
  await assertRejects(() => stream.allReady);
  await stream.cancel().catch(() => {});
});

Deno.test("J3: HoleQueue wakes multiple concurrent waiters and does not skip after Set.clear()", async () => {
  const set = new Set<Promise<string>>();
  let r1!: (s: string) => void;
  let r2!: (s: string) => void;
  const p1 = new Promise<string>((r) => (r1 = r));
  const p2 = new Promise<string>((r) => (r2 = r));
  set.add(p1);
  set.add(p2);

  const q = new HoleQueue<string>(set);
  // Two concurrent take() waiters on the same HoleQueue must both wake when promises settle.
  const t1 = q.take();
  const t2 = q.take();
  r1("a");
  r2("b");
  assertEquals((await Promise.all([t1, t2])).sort(), ["a", "b"]);

  // Clear set and add a single new promise (size <= previous tracked): must NOT be skipped!
  set.clear();
  set.add(Promise.resolve("c"));
  assertEquals(await q.take(), "c");
});

Deno.test("J6: renderToFlightStream with aborted signal does not hang on unresolved defer() promise", async () => {
  const ac = new AbortController();
  const never = new Promise<string>(() => {});
  function Page(): VNode {
    return h("div", null, h(Suspense, { fallback: h("span", null, "wait") }, h(AsyncChild, null)));
  }
  async function AsyncChild(): Promise<VNode> {
    const v = await never;
    return h("p", null, v);
  }
  const stream = renderToFlightStream(h(Page, null), { signal: ac.signal });
  const reader = stream.getReader();
  const first = await reader.read();
  assert(!first.done);
  ac.abort(new Error("aborted"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const done = await Promise.race([
    (async () => {
      try {
        while (!(await reader.read()).done) { /* drain */ }
      } catch { /* abort error expected */ }
      return "finished";
    })(),
    new Promise<string>((r) => (timer = setTimeout(() => r("hung"), 500))),
  ]).finally(() => clearTimeout(timer));
  assertEquals(done, "finished");
});

Deno.test("J7: concurrent async Suspense siblings do not clobber each other's useId scopes", async () => {
  function IdTag({ name }: { name: string }): VNode {
    return h("span", { "data-name": name, "data-id": useId() }, name);
  }
  async function Delayed({ name, ms }: { name: string; ms: number }): Promise<VNode> {
    await new Promise((r) => setTimeout(r, ms));
    return h(IdTag, { name });
  }
  const tree = h(
    "div",
    null,
    h(Suspense, { fallback: "a" }, h(Delayed, { name: "A", ms: 20 })),
    h(Suspense, { fallback: "b" }, h(Delayed, { name: "B", ms: 5 })),
  );
  const stream = await renderToReadableStream(tree);
  const html = await new Response(stream).text();
  const ids = [...html.matchAll(/data-id="([^"]+)"/g)].map((m) => m[1]);
  assertEquals(ids.length, 2);
  assert(ids[0] !== ids[1], `expected distinct IDs, got ${JSON.stringify(ids)}`);
});

Deno.test("J9: renderToString restores context scopes when a fragment child throws inside ErrorBoundary", async () => {
  const Ctx = createContext("outer");
  function Boom(): VNode {
    throw new Error("boom-inside-provider");
  }
  function Reader(): VNode {
    return h("b", null, useContext(Ctx));
  }
  const html = await renderToString(
    h(
      "div",
      null,
      h(
        ErrorBoundary,
        { fallback: () => h("i", null, "caught") },
        h(Ctx.Provider, { value: "inner" }, h(Boom, null)),
      ),
      h(Reader, null),
    ),
  );
  assertStringIncludes(html, "<i>caught</i>");
  assertStringIncludes(html, "<b>outer</b>");
});

Deno.test("L2: lustreServerKit drops receive/connect/send after stop() and prevents double-shutdown", () => {
  const sent: unknown[] = [];
  class FakeRuntime {
    constructor(..._args: unknown[]) {}
    send(msg: unknown) {
      sent.push(msg);
    }
  }
  const modules: LustreServerModules = {
    version: "5",
    island: () => h("div", null),
    to_string: () => "",
    configure_server_component: (c) => c,
    Runtime: FakeRuntime,
    register_callback: (cb) => ({ kind: "reg", cb }),
    deregister_callback: (cb) => ({ kind: "dereg", cb }),
    shutdown: () => ({ kind: "shutdown" }),
    client_message_to_json: (m) => m,
    runtime_message_decoder: () => ({}),
    run: (json) => ({ isOk: () => true, 0: json } as unknown as { isOk(): boolean }),
  };

  const kit = lustreServerKit(modules);
  const rt = kit.start(
    {
      init: () => [0, null],
      update: () => [0, null],
      view: () => "",
      config: {},
    },
    null,
    () => {},
  );
  assertEquals(kit.receive(rt, { kind: "ping" }), true);
  assertEquals(sent.length, 1);

  kit.stop(rt);
  assertEquals(sent.length, 2, "shutdown message sent once");

  // Second stop, receive, and connect after stop must all be ignored.
  kit.stop(rt);
  assertEquals(kit.receive(rt, { kind: "after-stop" }), false);
  const unsub = kit.connect(rt, () => {});
  unsub();
  assertEquals(sent.length, 2, "no messages sent after stop()");
});
