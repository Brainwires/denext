// Progressive Suspense streaming for `denext/preact/render-to-string` (`renderToReadableStream`)
// and `denext/preact/render-to-string/stream-node` (`renderToPipeableStream`).

import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { Writable } from "node:stream";
import { createContext, Fragment, h } from "../src/compat/preact/mod.ts";
import { useContext, useState } from "../src/compat/preact/hooks.ts";
import { Suspense } from "../src/compat/preact/compat.ts";
import { renderToReadableStream } from "../src/compat/preact/render-to-string.ts";
import { renderToPipeableStream } from "../src/compat/preact/render-to-string-stream-node.ts";

/** A manually controlled suspension resource. */
function deferredResource<T>() {
  let done = false;
  let value!: T;
  let error: unknown;
  let failed = false;
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res) => {
    resolve = (v) => {
      value = v;
      done = true;
      res();
    };
    reject = (e) => {
      error = e;
      failed = true;
      done = true;
      res();
    };
  });
  return {
    read(): T {
      if (!done) throw promise;
      if (failed) throw error;
      return value;
    },
    resolve,
    reject,
  };
}

/** Decode a single stream read into text (or null on EOF). */
async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
): Promise<string | null> {
  const { done, value } = await reader.read();
  return done ? null : decoder.decode(value);
}

Deno.test("preact renderToReadableStream: flushes shell fallback before suspended boundary resolves, with Preact markup", async () => {
  const res = deferredResource<string>();
  const Ctx = createContext("ctx");
  function Slow() {
    const val = res.read();
    const ctx = useContext(Ctx);
    const [n] = useState(7);
    return h(
      "section",
      { className: "ignored", class: "live", style: { color: "red" } } as never,
      h("input", { disabled: true, readOnly: true, value: val } as never),
      h("br", null),
      `${ctx}:${n}:<&>"'`,
    );
  }
  const tree = h(
    Ctx.Provider as never,
    { value: "ok" },
    h(
      "main",
      null,
      h("h1", null, "Title"),
      h(Suspense, { fallback: h("p", null, "loading...") }, h(Slow, null)),
      h("div", { dangerouslySetInnerHTML: { __html: "<b>raw</b>" } } as never),
    ),
  );

  const stream = renderToReadableStream(tree, { nonce: 'n<"1' });
  const reader = stream.getReader();
  const decoder = new TextDecoder();

  // First chunk arrives BEFORE res.resolve() is called.
  const first = await readChunk(reader, decoder);
  assert(first !== null);
  assertStringIncludes(first, "<h1>Title</h1>");
  assertStringIncludes(first, '<div data-dnx-b="dnx0"><p>loading...</p></div>');
  assertStringIncludes(first, "<div><b>raw</b></div>");
  assertStringIncludes(first, '<script nonce="n&lt;&quot;1">');
  assert(!first.includes("section"), "resolved content must not be in shell yet");

  // Resolve the suspended resource and read the streamed replacement template.
  res.resolve("hello");
  const second = await readChunk(reader, decoder);
  assert(second !== null);
  assertEquals(
    second,
    '<template data-dnx-r="dnx0"><section class="live" style="color:red;">' +
      `<input disabled value="hello" readonly/><br/>ok:7:&lt;&amp;>&quot;'</section></template>`,
  );
  assertEquals(await readChunk(reader, decoder), null);
  await stream.allReady;
});

Deno.test("preact renderToReadableStream: streams out-of-order sibling and nested Suspense boundaries", async () => {
  const outer = deferredResource<string>();
  const inner = deferredResource<string>();
  const sibling = deferredResource<string>();

  function Inner() {
    return h("em", null, inner.read());
  }
  function Outer() {
    return h(
      "div",
      null,
      h("span", null, outer.read()),
      h(Suspense, { fallback: h("i", null, "inner-fb") }, h(Inner, null)),
    );
  }
  function Sibling() {
    return h("b", null, sibling.read());
  }

  const tree = h(
    "article",
    null,
    h(Suspense, { fallback: h("i", null, "outer-fb") }, h(Outer, null)),
    h(Suspense, { fallback: h("i", null, "sib-fb") }, h(Sibling, null)),
  );

  const stream = renderToReadableStream(tree);
  const reader = stream.getReader();
  const decoder = new TextDecoder();

  const shell = await readChunk(reader, decoder);
  assert(shell !== null);
  assertStringIncludes(shell, '<div data-dnx-b="dnx0"><i>outer-fb</i></div>');
  assertStringIncludes(shell, '<div data-dnx-b="dnx1"><i>sib-fb</i></div>');
  assertStringIncludes(shell, "<script>");

  // Sibling resolves first (out of order).
  sibling.resolve("fast-sib");
  const c1 = await readChunk(reader, decoder);
  assertEquals(c1, '<template data-dnx-r="dnx1"><b>fast-sib</b></template>');

  // Outer resolves next, containing nested Suspense placeholder dnx2.
  outer.resolve("outer-val");
  const c2 = await readChunk(reader, decoder);
  assertEquals(
    c2,
    '<template data-dnx-r="dnx0"><div><span>outer-val</span>' +
      '<div data-dnx-b="dnx2"><i>inner-fb</i></div></div></template>',
  );

  // Nested inner resolves last.
  inner.resolve("inner-val");
  const c3 = await readChunk(reader, decoder);
  assertEquals(c3, '<template data-dnx-r="dnx2"><em>inner-val</em></template>');
  assertEquals(await readChunk(reader, decoder), null);
  await stream.allReady;
});

Deno.test("preact renderToReadableStream: awaiting allReady first writes every boundary inline without scripts", async () => {
  const slow = deferredResource<string>();
  function Slow() {
    return h("p", null, slow.read());
  }
  function Fast() {
    return h("span", null, "sync");
  }
  const tree = h(
    "div",
    null,
    h(Suspense, { fallback: h("i", null, "fb-fast") }, h(Fast, null)),
    h(Suspense, { fallback: h("i", null, "fb-slow") }, h(Slow, null)),
  );

  const stream = renderToReadableStream(tree);
  setTimeout(() => slow.resolve("done"), 5);
  await stream.allReady;
  const html = await new Response(stream).text();
  assertEquals(html, "<div><span>sync</span><!--$s--><p>done</p><!--/$s--></div>");
  assert(!html.includes("<script>"));
  assert(!html.includes("fb-"));
});

Deno.test("preact renderToReadableStream: non-suspending Suspense and async components", async () => {
  // Non-suspending boundary writes inline with no markers and no swap script.
  const plain = renderToReadableStream(
    h("div", null, h(Suspense, { fallback: h("i", null, "fb") }, h("b", null, "ok"))),
  );
  assertEquals(await new Response(plain).text(), "<div><b>ok</b></div>");
  await plain.allReady;

  // Async component inside Suspense streams after shell.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  async function AsyncChild() {
    await gate;
    return h("p", null, "from-async");
  }
  const stream = renderToReadableStream(
    h(
      "html",
      null,
      h(
        "body",
        null,
        h(Suspense, { fallback: h("span", null, "wait") }, h(AsyncChild as never, null)),
      ),
    ),
  );
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const chunk1 = await readChunk(reader, decoder);
  assert(chunk1 !== null);
  assertStringIncludes(chunk1, "<html><body>");
  assertStringIncludes(chunk1, '<div data-dnx-b="dnx0"><span>wait</span></div>');
  assert(!chunk1.includes("</body></html>"), "document closing tags held until stream tail");

  release();
  const chunk2 = await readChunk(reader, decoder);
  assertEquals(chunk2, '<template data-dnx-r="dnx0"><p>from-async</p></template>');
  const chunk3 = await readChunk(reader, decoder);
  assertEquals(chunk3, "</body></html>");
  assertEquals(await readChunk(reader, decoder), null);
  await stream.allReady;
});

Deno.test("preact renderToReadableStream: hole error reports to onError and preserves fallback", async () => {
  const bad = deferredResource<string>();
  const good = deferredResource<string>();
  const errors: unknown[] = [];

  function Bad() {
    return h("p", null, bad.read());
  }
  function Good() {
    return h("p", null, good.read());
  }
  const tree = h(
    "div",
    null,
    h(Suspense, { fallback: h("i", null, "bad-fb") }, h(Bad, null)),
    h(Suspense, { fallback: h("i", null, "good-fb") }, h(Good, null)),
  );

  const stream = renderToReadableStream(tree, { onError: (e) => errors.push(e) });
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const shell = await readChunk(reader, decoder);
  assert(shell !== null);
  assertStringIncludes(shell, "bad-fb");

  bad.reject(new Error("hole-boom"));
  good.resolve("good-ok");
  const next = await readChunk(reader, decoder);
  assertEquals(next, '<template data-dnx-r="dnx1"><p>good-ok</p></template>');
  assertEquals(await readChunk(reader, decoder), null);
  await stream.allReady;
  assertEquals(errors.map((e) => (e as Error).message), ["hole-boom"]);

  // Failed boundary settled before first read marks placeholder data-dnx-failed.
  const preFailedErrors: unknown[] = [];
  const preFailed = renderToReadableStream(
    h(
      "div",
      null,
      h(
        Suspense,
        { fallback: h("i", null, "kept") },
        h(() => {
          throw new Error("sync-hole-fail");
        }, null),
      ),
    ),
    { onError: (e) => preFailedErrors.push(e) },
  );
  await preFailed.allReady;
  const failedHtml = await new Response(preFailed).text();
  assertEquals(failedHtml, '<div><div data-dnx-b="dnx0" data-dnx-failed><i>kept</i></div></div>');
  assertEquals(preFailedErrors.map((e) => (e as Error).message), ["sync-hole-fail"]);
});

Deno.test("preact renderToReadableStream: signal abort and consumer cancel settle cleanly", async () => {
  // Mid-stream abort stops waiting on an unresolved boundary.
  const ac = new AbortController();
  const never = new Promise<void>(() => {});
  function Stuck(): never {
    throw never;
  }
  const tree = h("div", null, h(Suspense, { fallback: h("i", null, "fb") }, h(Stuck, null)));
  const stream = renderToReadableStream(tree, { signal: ac.signal });
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const shell = await readChunk(reader, decoder);
  assert(shell !== null);
  assertStringIncludes(shell, "fb");

  ac.abort(new Error("timed-out"));
  assertEquals(await readChunk(reader, decoder), null);
  await assertRejects(() => stream.allReady, Error, "timed-out");

  // Already-aborted signal with no custom reason rejects with AbortError.
  const preAborted = new AbortController();
  preAborted.abort();
  const s2 = renderToReadableStream(tree, { signal: preAborted.signal });
  await assertRejects(() => s2.allReady);

  // Consumer cancel settles allReady cleanly.
  const s3 = renderToReadableStream(tree);
  const r3 = s3.getReader();
  await readChunk(r3, decoder);
  await r3.cancel();
  await s3.allReady;
});

Deno.test("preact renderToReadableStream: async children array and sibling error suppression", async () => {
  async function SlowPiece() {
    await Promise.resolve();
    return h("span", null, "a");
  }
  const ok = renderToReadableStream(
    h(
      Fragment,
      null,
      [],
      h("p", null, [h("b", null, "only")]),
      h(SlowPiece as never, null),
      "tail",
    ),
  );
  assertEquals(await new Response(ok).text(), "<p><b>only</b></p><span>a</span>tail");

  const errors: unknown[] = [];
  function Thrower(): never {
    throw new Error("sibling-err");
  }
  const broken = renderToReadableStream(
    h("div", null, h(SlowPiece as never, null), h(Thrower, null)),
    { onError: (e) => errors.push(e) },
  );
  await assertRejects(() => broken.allReady, Error, "sibling-err");
  assertEquals(errors.map((e) => (e as Error).message), ["sibling-err"]);
});

Deno.test("preact renderToPipeableStream: streams shell on onShellReady before slow Suspense resolves", async () => {
  const slow = deferredResource<string>();
  function Slow() {
    return h("p", null, slow.read());
  }
  const tree = h(
    "div",
    null,
    h("h1", null, "Shell"),
    h(Suspense, { fallback: h("i", null, "wait") }, h(Slow, null)),
  );

  const chunks: string[] = [];
  const events: string[] = [];
  let shellFlushed!: () => void;
  const waitForShellChunk = new Promise<void>((r) => (shellFlushed = r));

  const finished = new Promise<void>((resolve) => {
    const s = renderToPipeableStream(tree, {
      nonce: "pipe-nonce",
      onShellReady() {
        events.push("shell");
        s.pipe(
          new Writable({
            write(chunk, _enc, cb) {
              chunks.push(new TextDecoder().decode(chunk));
              if (chunks.length === 1) shellFlushed();
              cb();
            },
            final(cb) {
              cb();
              resolve();
            },
          }),
        );
      },
      onAllReady() {
        events.push("all");
      },
    });
  });

  // Shell chunk arrives BEFORE slow resolves, and onAllReady has NOT fired yet.
  await waitForShellChunk;
  assertEquals(events, ["shell"]);
  assertStringIncludes(chunks[0], "<h1>Shell</h1>");
  assertStringIncludes(chunks[0], '<div data-dnx-b="dnx0"><i>wait</i></div>');
  assertMatch(chunks[0], /<script nonce="pipe-nonce">/);
  assert(!chunks[0].includes("streamed-body"));

  slow.resolve("streamed-body");
  await finished;
  assertEquals(events, ["shell", "all"]);
  assertEquals(chunks[1], '<template data-dnx-r="dnx0"><p>streamed-body</p></template>');
});

Deno.test("preact renderToPipeableStream: mid-stream abort and hole error handling", async () => {
  // 1. Mid-stream abort after onShellReady stops pending Suspense without firing onAllReady.
  const never = new Promise<void>(() => {});
  const stuckTree = h(
    "div",
    null,
    h(
      Suspense,
      { fallback: h("i", null, "pending") },
      h(() => {
        throw never;
      }, null),
    ),
  );
  const abortErrors: unknown[] = [];
  let allReadyCalled = false;
  await new Promise<void>((resolve) => {
    const s = renderToPipeableStream(stuckTree, {
      onShellReady() {
        s.pipe(
          new Writable({
            write(_c, _e, cb) {
              cb();
              s.abort(new Error("client-gone"));
            },
            final(cb) {
              cb();
              resolve();
            },
          }),
        );
      },
      onAllReady() {
        allReadyCalled = true;
      },
      onError(err) {
        abortErrors.push(err);
      },
    });
  });
  assertEquals(allReadyCalled, false);
  assertEquals(abortErrors.map((e) => (e as Error).message), ["client-gone"]);

  // 2. Abort directly inside onShellReady skips pumping.
  const insideAbortErrors: unknown[] = [];
  let insideAllReady = false;
  await new Promise<void>((resolve) => {
    const s = renderToPipeableStream(h("p", null, "x"), {
      onShellReady() {
        s.abort(new Error("abort-in-shell-ready"));
        resolve();
      },
      onAllReady() {
        insideAllReady = true;
      },
      onError(e) {
        insideAbortErrors.push(e);
      },
    });
  });
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(insideAllReady, false);
  assertEquals(insideAbortErrors.map((e) => (e as Error).message), ["abort-in-shell-ready"]);

  // 3. Streamed hole error reports to onError (not onShellError) and still completes.
  const failingHole = deferredResource<string>();
  const holeErrors: unknown[] = [];
  let shellErrorCalled = false;
  const out: string[] = [];
  await new Promise<void>((resolve) => {
    const s = renderToPipeableStream(
      h(
        "div",
        null,
        h(
          Suspense,
          { fallback: h("i", null, "fb") },
          h(() => h("p", null, failingHole.read()), null),
        ),
      ),
      {
        onShellReady() {
          s.pipe(
            new Writable({
              write(c, _e, cb) {
                out.push(new TextDecoder().decode(c));
                cb();
              },
              final(cb) {
                cb();
                resolve();
              },
            }),
          );
          failingHole.reject(new Error("late-hole-err"));
        },
        onShellError() {
          shellErrorCalled = true;
        },
        onError(e) {
          holeErrors.push(e);
        },
      },
    );
  });
  assertEquals(shellErrorCalled, false);
  assertEquals(holeErrors.map((e) => (e as Error).message), ["late-hole-err"]);
  assertStringIncludes(out.join(""), '<div data-dnx-b="dnx0"><i>fb</i></div>');
});
