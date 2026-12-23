// Tests for Track 3 Deliverable 1: Agent-Native Runtime Errors.
// Covers all 9 symbolic DENEXT_* codes, component stacks + _source/__source file:line,
// docs URLs, skill anchors, compact production output unchanged, denext_explain_error
// (numeric + symbolic), denext_dev_logs enrichment, and docs page anchor parity.

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  ERR_ASYNC_COMPONENT,
  ERR_CLASS_DISABLED,
  ERR_FORM_ACTIONS_OFF,
  ERR_HOOK_BOUNDARIES_OFF,
  ERR_HREF_PARAMS_OFF,
  ERR_IMAGE_BLUR_OFF,
  ERR_INVALID_CHILD,
  ERR_MORE_HOOKS,
  ERR_UPDATE_DEPTH,
  reconcilerError,
} from "../src/client/fiber/errors.ts";
import {
  ERROR_DOCS_BASE,
  ERROR_SKILL_ANCHOR,
  findReconcilerErrors,
  installErrorTexts,
  lookupReconcilerError,
  RECONCILER_ERROR_CATALOG,
} from "../src/client/fiber/error-texts.ts";
import type { Fiber } from "../src/client/fiber/fiber.ts";
import { explainErrorTool } from "../src/mcp/explain.ts";
import { runTool } from "../src/mcp/tools.ts";

const EXPECTED_CODES: ReadonlyArray<readonly [number, string]> = [
  [ERR_MORE_HOOKS, "DENEXT_MORE_HOOKS"],
  [ERR_UPDATE_DEPTH, "DENEXT_UPDATE_DEPTH"],
  [ERR_ASYNC_COMPONENT, "DENEXT_ASYNC_COMPONENT"],
  [ERR_CLASS_DISABLED, "DENEXT_CLASS_DISABLED"],
  [ERR_FORM_ACTIONS_OFF, "DENEXT_FORM_ACTIONS_OFF"],
  [ERR_HOOK_BOUNDARIES_OFF, "DENEXT_HOOK_BOUNDARIES_OFF"],
  [ERR_HREF_PARAMS_OFF, "DENEXT_HREF_PARAMS_OFF"],
  [ERR_IMAGE_BLUR_OFF, "DENEXT_IMAGE_BLUR_OFF"],
  [ERR_INVALID_CHILD, "DENEXT_INVALID_CHILD"],
];

function withDev<T>(on: boolean, fn: () => T): T {
  const g = globalThis as { __denextDev?: boolean };
  const prev = g.__denextDev;
  g.__denextDev = on;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete g.__denextDev;
    else g.__denextDev = prev;
  }
}

function fakeComponentFiber(
  fn: () => unknown,
  parent: Fiber | null = null,
  source?: { fileName: string; lineNumber: number; columnNumber?: number },
  useDoubleUnderscore = false,
): Fiber {
  const vnode: Record<string, unknown> = { type: fn, props: null, key: null };
  if (source) {
    vnode[useDoubleUnderscore ? "__source" : "_source"] = source;
  }
  return {
    tag: "component",
    vnode,
    return: parent,
  } as unknown as Fiber;
}

Deno.test("agent errors: production compact format is completely unchanged (zero bundle growth)", () => {
  installErrorTexts(false);
  try {
    for (const [code] of EXPECTED_CODES) {
      assertEquals(
        reconcilerError(code, "Demo").message,
        `denext: error ${code} in <Demo> (a dev build has the full message)`,
      );
      assertEquals(
        reconcilerError(code).message,
        `denext: error ${code} (a dev build has the full message)`,
      );
    }
  } finally {
    installErrorTexts(true);
  }
});

Deno.test("agent errors: all 9 codes emit [DENEXT_*], fix, docs URL, and skill anchor in dev", () => {
  installErrorTexts(true);
  assertEquals(Object.keys(RECONCILER_ERROR_CATALOG).length, 9);

  for (const [code, symbolic] of EXPECTED_CODES) {
    const entry = RECONCILER_ERROR_CATALOG[code];
    assert(entry, `catalog entry missing for code ${code}`);
    assertEquals(entry.name, symbolic);
    assertEquals(entry.docsUrl, `${ERROR_DOCS_BASE}#${symbolic}`);
    assertEquals(entry.skillAnchor, ERROR_SKILL_ANCHOR);

    const msg = reconcilerError(code, "Widget").message;
    assertStringIncludes(msg, `[${symbolic}]`);
    assertStringIncludes(msg, "Fix:");
    assertStringIncludes(msg, `Docs: https://denext.dev/docs/errors#${symbolic}`);
    assertStringIncludes(msg, "skill: skills/denext/SKILL.md#errors");
  }
});

Deno.test("agent errors: component stack + _source/__source file:line emitted for ALL error codes in dev", () => {
  installErrorTexts(true);
  function AppShell() {
    return null;
  }
  function UserCard() {
    return null;
  }

  const rootFiber = fakeComponentFiber(AppShell, null, {
    fileName: "app/layout.tsx",
    lineNumber: 14,
  });
  const childFiber = fakeComponentFiber(
    UserCard,
    rootFiber,
    { fileName: "app/user-card.tsx", lineNumber: 27 },
    true, // exercises __source metadata path as well as _source
  );

  withDev(true, () => {
    for (const [code, symbolic] of EXPECTED_CODES) {
      const msg = reconcilerError(code, "UserCard", childFiber).message;
      assertStringIncludes(msg, `[${symbolic}]`);
      assertStringIncludes(msg, "\n    in UserCard (app/user-card.tsx:27)");
      assertStringIncludes(msg, "\n    in AppShell (app/layout.tsx:14)");
    }
  });
});

Deno.test("agent errors: lookupReconcilerError and findReconcilerErrors resolve both numeric and symbolic codes", () => {
  assertEquals(lookupReconcilerError(2)?.name, "DENEXT_UPDATE_DEPTH");
  assertEquals(lookupReconcilerError("2")?.name, "DENEXT_UPDATE_DEPTH");
  assertEquals(lookupReconcilerError("denext: error 10")?.name, "DENEXT_INVALID_CHILD");
  assertEquals(lookupReconcilerError("DENEXT_MORE_HOOKS")?.code, ERR_MORE_HOOKS);
  assertEquals(lookupReconcilerError("denext_async_component")?.code, ERR_ASYNC_COMPONENT);
  assertEquals(lookupReconcilerError("DENEXT_UNKNOWN"), undefined);

  const numeric = findReconcilerErrors(
    "Uncaught Error: denext: error 2 in <Counter> (a dev build has the full message)",
  );
  assertEquals(numeric.length, 1);
  assertEquals(numeric[0].entry.name, "DENEXT_UPDATE_DEPTH");
  assertEquals(numeric[0].component, "Counter");
  assertEquals(numeric[0].matchedBy, "numeric");

  const symbolic = findReconcilerErrors(
    "[DENEXT_ASYNC_COMPONENT] denext: async components are server-only; cannot render <Feed> on the client.",
  );
  assertEquals(symbolic.length, 1);
  assertEquals(symbolic[0].entry.code, ERR_ASYNC_COMPONENT);
  assertEquals(symbolic[0].component, "Feed");
  assertEquals(symbolic[0].matchedBy, "symbolic");
});

Deno.test("denext_explain_error: explains both numeric and symbolic reconciler errors", async () => {
  const numericRes = explainErrorTool(
    { output: "Error: denext: error 2 in <Looper> (a dev build has the full message)" },
    Deno.cwd(),
  );
  assert(!numericRes.isError);
  assertStringIncludes(numericRes.text, "[DENEXT_UPDATE_DEPTH]");
  assertStringIncludes(numericRes.text, "<Looper>");
  assertStringIncludes(numericRes.text, "https://denext.dev/docs/errors#DENEXT_UPDATE_DEPTH");
  assertStringIncludes(numericRes.text, "skills/denext/SKILL.md#errors");

  const symRes = await runTool("denext_explain_error", {
    output: "[DENEXT_INVALID_CHILD] denext: objects are not valid as a child.",
  });
  assert(!symRes.isError);
  assertStringIncludes(symRes.content[0].text, "[DENEXT_INVALID_CHILD]");
  assertStringIncludes(symRes.content[0].text, "code 10");
  assertStringIncludes(
    symRes.content[0].text,
    "https://denext.dev/docs/errors#DENEXT_INVALID_CHILD",
  );

  const structuredRes = explainErrorTool(
    { diagnostic: { code: "DENEXT_MORE_HOOKS", message: "conditional hook", component: "Panel" } },
    Deno.cwd(),
  );
  assert(!structuredRes.isError);
  assertStringIncludes(structuredRes.text, "[DENEXT_MORE_HOOKS]");
  assertStringIncludes(structuredRes.text, "<Panel>");
});

Deno.test("denext_dev_logs: enriches runtime reconciler errors with structured guidance", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext-agent-err-logs-" });
  const ac = new AbortController();
  const { promise, resolve } = Promise.withResolvers<number>();
  const srv = Deno.serve(
    { port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen: ({ port }) => resolve(port) },
    () =>
      Response.json({
        events: [
          {
            kind: "error",
            source: "browser",
            level: "error",
            message: "denext: error 3 in <AsyncWidget> (a dev build has the full message)",
          },
        ],
        total: 1,
      }),
  );
  const port = await promise;
  try {
    await Deno.mkdir(`${dir}/.denext`, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/.denext/dev.json`,
      JSON.stringify({
        origin: `http://127.0.0.1:${port}`,
        port,
        hostname: "127.0.0.1",
        pid: 1234,
      }),
    );
    const res = await runTool("denext_dev_logs", { dir });
    assert(!res.isError);
    assertStringIncludes(res.content[0].text, "[DENEXT_ASYNC_COMPONENT]");
    assertStringIncludes(
      res.content[0].text,
      "https://denext.dev/docs/errors#DENEXT_ASYNC_COMPONENT",
    );
    assertStringIncludes(res.content[0].text, "skills/denext/SKILL.md#errors");
  } finally {
    ac.abort();
    await srv.finished;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("docs page site/app/docs/errors/page.tsx documents every DENEXT_* error code", async () => {
  const src = await Deno.readTextFile(new URL("../site/app/docs/errors/page.tsx", import.meta.url));
  for (const [, symbolic] of EXPECTED_CODES) {
    assertStringIncludes(src, symbolic, `docs page missing ${symbolic}`);
  }
  assertStringIncludes(src, "id={err.name}");
});
