// Tests for Track 3 Deliverable 2: `denext verify` + `denext_verify` MCP tool.
// Unit tests all 9 DOM/a11y/geometry/contrast checks, WCAG contrast math, matrix execution
// over a mock CDP client, text/JSON reporting, CLI argument helpers, and `denext_verify`.

import {
  assert,
  assertAlmostEquals,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  ALL_CHECKS,
  compositeOver,
  contrastRatio,
  type DomNodeSnapshot,
  type DomSnapshot,
  formatVerifyJson,
  formatVerifyText,
  isLargeText,
  minimumContrastRatio,
  parseCssColor,
  relativeLuminance,
  runDomChecks,
  type VerifyCdpClient,
  verifyMatrix,
  type VerifyOptions,
  verifySnapshot,
} from "../src/verify/mod.ts";
import type { CommandContext } from "../src/cli/command.ts";
import {
  parseCheckIds,
  parseColorSchemes,
  parseNumberList,
  resolveVerifyUrls,
  runVerifyCommand,
  verifyCommand,
  type VerifyCommandDeps,
} from "../src/cli/commands/verify.ts";
import { buildRegistry } from "../src/cli/register.ts";
import { runTool } from "../src/mcp/tools.ts";

/** Build a clean default DOM node, overriding only the properties a test cares about. */
function makeNode(id: number, overrides: Partial<DomNodeSnapshot> = {}): DomNodeSnapshot {
  return {
    id,
    parentId: -1,
    tag: "div",
    selector: `#node-${id}`,
    rect: { x: 16, y: 16, width: 120, height: 48 },
    visible: true,
    text: "",
    hasOwnText: false,
    interactive: false,
    focusable: false,
    disabled: false,
    tabIndex: null,
    role: null,
    accessibleName: "",
    ariaHidden: false,
    position: "static",
    zIndex: 0,
    overflowX: "visible",
    overflowY: "visible",
    scrollWidth: 120,
    clientWidth: 120,
    scrollHeight: 48,
    clientHeight: 48,
    color: "#111111",
    backgroundColor: "#ffffff",
    fontSize: 16,
    fontWeight: 400,
    ...overrides,
  };
}

function makeSnapshot(nodes: DomNodeSnapshot[], overrides: Partial<DomSnapshot> = {}): DomSnapshot {
  return {
    url: "http://localhost:3000/",
    viewport: { width: 390, height: 844 },
    document: { scrollWidth: 390, scrollHeight: 844 },
    nodes,
    ...overrides,
  };
}

// ── WCAG Contrast Math ────────────────────────────────────────────────────────

Deno.test("contrast: parses hex, rgb/rgba, hsl/hsla, and named CSS colors", () => {
  assertEquals(parseCssColor("#fff"), { r: 255, g: 255, b: 255, a: 1 });
  assertEquals(parseCssColor("#000000"), { r: 0, g: 0, b: 0, a: 1 });
  assertEquals(parseCssColor("rgb(10, 20, 30)"), { r: 10, g: 20, b: 30, a: 1 });
  assertEquals(parseCssColor("rgba(10, 20, 30, 0.5)"), { r: 10, g: 20, b: 30, a: 0.5 });
  assertEquals(parseCssColor("rgb(255 0 128 / 50%)"), { r: 255, g: 0, b: 128, a: 0.5 });
  assertEquals(parseCssColor("hsl(0, 100%, 50%)"), { r: 255, g: 0, b: 0, a: 1 });
  assertEquals(parseCssColor("black"), { r: 0, g: 0, b: 0, a: 1 });
  assertEquals(parseCssColor("not-a-color"), null);
});

Deno.test("contrast: computes accurate WCAG 2.1 luminance, contrast ratio, compositing, and large-text thresholds", () => {
  assertAlmostEquals(relativeLuminance({ r: 0, g: 0, b: 0, a: 1 }), 0, 1e-6);
  assertAlmostEquals(relativeLuminance({ r: 255, g: 255, b: 255, a: 1 }), 1, 1e-6);
  assertAlmostEquals(contrastRatio("#000000", "#ffffff")!, 21, 1e-2);
  assertAlmostEquals(contrastRatio("#767676", "#ffffff")!, 4.54, 0.02);
  assertAlmostEquals(contrastRatio("#999999", "#ffffff")!, 2.85, 0.02);

  // Alpha compositing: 50% black over white = mid-gray (~127.5)
  const blended = compositeOver({ r: 0, g: 0, b: 0, a: 0.5 }, { r: 255, g: 255, b: 255, a: 1 });
  assertAlmostEquals(blended.r, 127.5, 0.5);
  assert(contrastRatio("rgba(0, 0, 0, 0.3)", "#ffffff")! < 4.5);

  assertEquals(isLargeText(24, 400), true);
  assertEquals(isLargeText(18.66, 700), true);
  assertEquals(isLargeText(18.66, "bold"), true);
  assertEquals(isLargeText(18, 700), false);
  assertEquals(minimumContrastRatio(16, 400), 4.5);
  assertEquals(minimumContrastRatio(24, 400), 3.0);
});

// ── All 9 Verification Checks ─────────────────────────────────────────────────

Deno.test("verify checks: clean page produces zero findings", () => {
  const snap = makeSnapshot([
    makeNode(0, {
      tag: "button",
      selector: "#submit",
      rect: { x: 20, y: 80, width: 120, height: 48 },
      interactive: true,
      focusable: true,
      text: "Submit",
      hasOwnText: true,
      accessibleName: "Submit",
      color: "#111111",
      backgroundColor: "#ffffff",
    }),
  ]);
  assertEquals(runDomChecks(snap), []);
});

Deno.test("verify check 1: clipped-text detects hidden/clip overflow with scroll > client", () => {
  const snap = makeSnapshot([
    makeNode(0, {
      tag: "p",
      selector: ".headline",
      text: "Very long truncated headline text",
      hasOwnText: true,
      overflowX: "hidden",
      scrollWidth: 320,
      clientWidth: 140,
    }),
  ]);
  const findings = runDomChecks(snap, { checks: ["clipped-text"] });
  assertEquals(findings.length, 1);
  assertEquals(findings[0].check, "clipped-text");
  assertEquals(findings[0].selector, ".headline");
});

Deno.test("verify check 2: overlapping-controls detects intersecting interactive siblings", () => {
  const snap = makeSnapshot([
    makeNode(0, {
      tag: "button",
      selector: "#btn-a",
      rect: { x: 20, y: 100, width: 100, height: 48 },
      interactive: true,
      accessibleName: "Save",
    }),
    makeNode(1, {
      tag: "button",
      selector: "#btn-b",
      rect: { x: 90, y: 110, width: 100, height: 48 },
      interactive: true,
      accessibleName: "Cancel",
    }),
  ]);
  const findings = runDomChecks(snap, { checks: ["overlapping-controls"] });
  assertEquals(findings.length, 1);
  assertEquals(findings[0].check, "overlapping-controls");
  assertStringIncludes(findings[0].message, "#btn-b");
});

Deno.test("verify check 3: occluded-control detects control covered by fixed/sticky bar", () => {
  const snap = makeSnapshot([
    makeNode(0, {
      tag: "button",
      selector: "#cta",
      rect: { x: 20, y: 780, width: 160, height: 48 },
      interactive: true,
      accessibleName: "Continue",
      position: "static",
      zIndex: 0,
    }),
    makeNode(1, {
      tag: "nav",
      selector: "#bottom-bar",
      rect: { x: 0, y: 760, width: 390, height: 84 },
      position: "fixed",
      zIndex: 50,
    }),
  ]);
  const findings = runDomChecks(snap, { checks: ["occluded-control"] });
  assertEquals(findings.length, 1);
  assertEquals(findings[0].check, "occluded-control");
  assertStringIncludes(findings[0].message, "#bottom-bar");
});

Deno.test("verify check 4: safe-area-violation detects interactive element inside unsafe insets", () => {
  const snap = makeSnapshot(
    [
      makeNode(0, {
        tag: "button",
        selector: "#back-btn",
        rect: { x: 8, y: 12, width: 48, height: 48 },
        interactive: true,
        accessibleName: "Back",
      }),
    ],
    { safeAreaInsets: { top: 47, right: 0, bottom: 34, left: 0 } },
  );
  const findings = runDomChecks(snap, { checks: ["safe-area-violation"] });
  assertEquals(findings.length, 1);
  assertEquals(findings[0].check, "safe-area-violation");
  assertStringIncludes(findings[0].message, "top");
});

Deno.test("verify check 5: small-tap-target enforces 44x44 mobile default and configurable desktop min", () => {
  const mobileSnap = makeSnapshot([
    makeNode(0, {
      tag: "button",
      selector: "#icon-x",
      rect: { x: 20, y: 80, width: 28, height: 28 },
      interactive: true,
      accessibleName: "Close",
    }),
  ]);
  const mobileFindings = runDomChecks(mobileSnap, { checks: ["small-tap-target"] });
  assertEquals(mobileFindings.length, 1);
  assertEquals(mobileFindings[0].check, "small-tap-target");

  const desktopSnap = makeSnapshot(mobileSnap.nodes as DomNodeSnapshot[], {
    viewport: { width: 1280, height: 900 },
    document: { scrollWidth: 1280, scrollHeight: 900 },
  });
  // 28x28 passes desktop's 24x24 default, fails when minTapTargetPx is explicitly 32
  assertEquals(runDomChecks(desktopSnap, { checks: ["small-tap-target"] }).length, 0);
  assertEquals(
    runDomChecks(desktopSnap, { checks: ["small-tap-target"], minTapTargetPx: 32 }).length,
    1,
  );
});

Deno.test("verify check 6: horizontal-overflow flags document scrollWidth > viewport width", () => {
  const snap = makeSnapshot(
    [
      makeNode(0, {
        selector: ".wide-table",
        rect: { x: 0, y: 100, width: 520, height: 200 },
      }),
    ],
    { document: { scrollWidth: 520, scrollHeight: 844 } },
  );
  const findings = runDomChecks(snap, { checks: ["horizontal-overflow"] });
  assertEquals(findings.length, 1);
  assertEquals(findings[0].check, "horizontal-overflow");
  assertEquals(findings[0].selector, ".wide-table");
});

Deno.test("verify check 7: low-contrast flags text below WCAG AA 4.5:1 (normal) and 3.0:1 (large)", () => {
  const snap = makeSnapshot([
    makeNode(0, {
      tag: "p",
      selector: ".muted",
      text: "Low contrast body text",
      hasOwnText: true,
      color: "#aaaaaa",
      backgroundColor: "#ffffff",
      fontSize: 16,
    }),
    makeNode(1, {
      tag: "h1",
      selector: ".hero-title",
      text: "Large heading passes at 3.5:1",
      hasOwnText: true,
      color: "#888888",
      backgroundColor: "#ffffff",
      fontSize: 28,
      fontWeight: 700,
    }),
  ]);
  const findings = runDomChecks(snap, { checks: ["low-contrast"] });
  assertEquals(findings.length, 1);
  assertEquals(findings[0].selector, ".muted");
});

Deno.test("verify check 8: unnamed-control flags interactive elements with empty accessible name", () => {
  const snap = makeSnapshot([
    makeNode(0, {
      tag: "button",
      selector: "#mystery-btn",
      rect: { x: 20, y: 100, width: 48, height: 48 },
      interactive: true,
      accessibleName: "   ",
    }),
  ]);
  const findings = runDomChecks(snap, { checks: ["unnamed-control"] });
  assertEquals(findings.length, 1);
  assertEquals(findings[0].check, "unnamed-control");
  assertEquals(findings[0].selector, "#mystery-btn");
});

Deno.test("verify check 9: hidden-focusable flags focusable descendants inside aria-hidden='true'", () => {
  const snap = makeSnapshot([
    makeNode(0, {
      tag: "a",
      selector: "#hidden-link",
      interactive: true,
      focusable: true,
      ariaHidden: true,
      tabIndex: null,
      accessibleName: "Secret",
    }),
    makeNode(1, {
      tag: "button",
      selector: "#properly-unfocusable",
      interactive: true,
      focusable: false,
      ariaHidden: true,
      tabIndex: -1,
      accessibleName: "Inert",
    }),
  ]);
  const findings = runDomChecks(snap, { checks: ["hidden-focusable"] });
  assertEquals(findings.length, 1);
  assertEquals(findings[0].selector, "#hidden-link");
});

// ── Matrix Runner, Reporter, CLI & MCP Handler ────────────────────────────────

Deno.test("verifyMatrix: iterates light/dark × widths × textScales via CDP Emulation", async () => {
  const calls: Array<{ method: string; params?: unknown }> = [];
  const mockClient: VerifyCdpClient = {
    send<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      if (method === "Runtime.evaluate") {
        const expr = (params as { expression: string }).expression;
        if (expr.includes("safe-area-inset-top")) {
          return Promise.resolve({
            result: {
              value: makeSnapshot([
                makeNode(0, {
                  tag: "button",
                  selector: "#ok",
                  rect: { x: 20, y: 60, width: 100, height: 48 },
                  interactive: true,
                  accessibleName: "OK",
                }),
              ]),
            },
          } as T);
        }
        return Promise.resolve({ result: { value: true } } as T);
      }
      return Promise.resolve({} as T);
    },
  };

  const report = await verifyMatrix(mockClient, {
    urls: ["http://localhost:3000/"],
    colorSchemes: ["light", "dark"],
    widths: [390, 1280],
    textScales: [1, 1.5],
  });

  assertEquals(report.passed, true);
  assertEquals(report.variantCount, 8);
  assertEquals(calls.filter((c) => c.method === "Emulation.setEmulatedMedia").length, 2);
  assertEquals(calls.filter((c) => c.method === "Emulation.setDeviceMetricsOverride").length, 4);

  const text = formatVerifyText(report);
  assertStringIncludes(text, "denext verify: PASS");
  assertStringIncludes(text, "8 variant(s)");
  const parsed = JSON.parse(formatVerifyJson(report));
  assertEquals(parsed.variantCount, 8);
});

Deno.test("denext_verify MCP tool audits serialized snapshots in text and JSON modes", async () => {
  const failingSnap = makeSnapshot([
    makeNode(0, {
      tag: "button",
      selector: "#no-name",
      rect: { x: 20, y: 60, width: 48, height: 48 },
      interactive: true,
      accessibleName: "",
    }),
  ]);

  const textRes = await runTool("denext_verify", { snapshot: failingSnap });
  assertEquals(textRes.isError, true);
  assertStringIncludes(textRes.content[0].text, "FAIL");
  assertStringIncludes(textRes.content[0].text, "unnamed-control");

  const jsonRes = await runTool("denext_verify", { snapshot: failingSnap, format: "json" });
  assertEquals(jsonRes.isError, true);
  const data = JSON.parse(jsonRes.content[0].text);
  assertEquals(data.passed, false);
  assertEquals(data.countsByCheck["unnamed-control"], 1);

  const cleanReport = verifySnapshot(makeSnapshot([]));
  assertEquals(cleanReport.passed, true);
  assertEquals(ALL_CHECKS.length, 9);
});

Deno.test("verify CLI helpers & command registration parse flags cleanly", () => {
  assertEquals(parseNumberList(undefined, "widths"), undefined);
  assertEquals(parseNumberList(42, "widths"), undefined);
  assertEquals(parseNumberList("   ", "widths"), undefined);
  assertEquals(parseNumberList("390,768,1280", "widths"), [390, 768, 1280]);
  assertThrows(() => parseNumberList("390,abc", "widths"), Error, "invalid --widths");
  assertThrows(() => parseNumberList("390,0", "widths"), Error, "invalid --widths");
  assertThrows(() => parseNumberList("-5", "widths"), Error, "invalid --widths");

  assertEquals(parseColorSchemes(undefined), undefined);
  assertEquals(parseColorSchemes("   "), undefined);
  assertEquals(parseColorSchemes(" , "), undefined);
  assertEquals(parseColorSchemes("light,dark"), ["light", "dark"]);
  assertEquals(parseColorSchemes("light,LIGHT,dark"), ["light", "dark"]);

  assertEquals(parseCheckIds(undefined), undefined);
  assertEquals(parseCheckIds(" , "), undefined);
  assertEquals(parseCheckIds("low-contrast,unnamed-control"), ["low-contrast", "unnamed-control"]);
  assertEquals(parseCheckIds("low-contrast,low-contrast"), ["low-contrast", "low-contrast"]);

  assertEquals(resolveVerifyUrls([], "http://localhost:3000/"), ["http://localhost:3000/"]);
  assertEquals(
    resolveVerifyUrls(["about", "/pricing", "https://example.com/a"], "http://localhost:3000"),
    [
      "http://localhost:3000/about",
      "http://localhost:3000/pricing",
      "https://example.com/a",
    ],
  );
  assertThrows(() => parseColorSchemes("sepia"));
  assertThrows(() => parseCheckIds("not-a-check"));

  const reg = buildRegistry();
  const parsed = reg.parse([
    "verify",
    "/home",
    "--widths",
    "390,1280",
    "--modes",
    "dark",
    "--json",
  ]);
  assertEquals(parsed.kind, "run");
  if (parsed.kind === "run") {
    assertEquals(parsed.command.name, "verify");
    assertEquals(parsed.ctx.positionals, ["/home"]);
    assertEquals(parsed.ctx.flags.widths, "390,1280");
    assertEquals(parsed.ctx.flags.modes, "dark");
    assertEquals(parsed.ctx.global.json, true);
  }
});

function makeVerifyCtx(
  positionals: string[],
  flags: Record<string, string | number | boolean> = {},
  global: Partial<CommandContext["global"]> = {},
): CommandContext {
  return {
    positionals,
    flags,
    global: { json: false, verbose: false, quiet: false, ...global },
    rest: [],
  };
}

class VerifyExitSignal extends Error {
  constructor(readonly code: number) {
    super(`exit:${code}`);
  }
}

Deno.test("runVerifyCommand defaults flags and logs text output on pass", async () => {
  const seen: VerifyOptions[] = [];
  const logs: string[] = [];
  const deps: VerifyCommandDeps = {
    verify: (opts) => {
      seen.push(opts);
      return Promise.resolve(verifySnapshot(makeSnapshot([])));
    },
    log: (line) => logs.push(line),
    exit: (code) => {
      throw new VerifyExitSignal(code);
    },
  };

  await runVerifyCommand(makeVerifyCtx([]), deps);
  assertEquals(seen[0], {
    urls: ["http://localhost:3000/"],
    cdpUrl: undefined,
    widths: undefined,
    colorSchemes: undefined,
    textScales: undefined,
    minTapTargetPx: undefined,
    checks: undefined,
  });
  assertStringIncludes(logs[0], "denext verify: PASS");
});

Deno.test("runVerifyCommand forwards explicit flags, formats JSON, and exits(1) on failure", async () => {
  const seen: VerifyOptions[] = [];
  const logs: string[] = [];
  const failReport = verifySnapshot(
    makeSnapshot([
      makeNode(0, {
        tag: "button",
        selector: "#unnamed",
        rect: { x: 20, y: 60, width: 48, height: 48 },
        interactive: true,
        accessibleName: "",
      }),
    ]),
  );
  const deps: VerifyCommandDeps = {
    verify: (opts) => {
      seen.push(opts);
      return Promise.resolve(failReport);
    },
    log: (line) => logs.push(line),
    exit: (code) => {
      throw new VerifyExitSignal(code);
    },
  };

  const err = await assertRejects(
    () =>
      runVerifyCommand(
        makeVerifyCtx(
          ["/pricing"],
          {
            "base-url": "http://127.0.0.1:4000/",
            "cdp-url": "ws://127.0.0.1:9222/devtools/page/1",
            widths: "390,1280",
            modes: "dark",
            "text-scale": "1,1.5",
            "min-tap-target": 40,
            checks: "unnamed-control",
          },
          { json: true },
        ),
        deps,
      ),
    VerifyExitSignal,
  );
  assertEquals(err.code, 1);
  assertEquals(seen[0], {
    urls: ["http://127.0.0.1:4000/pricing"],
    cdpUrl: "ws://127.0.0.1:9222/devtools/page/1",
    widths: [390, 1280],
    colorSchemes: ["dark"],
    textScales: [1, 1.5],
    minTapTargetPx: 40,
    checks: ["unnamed-control"],
  });
  assertEquals(JSON.parse(logs[0]).passed, false);
});

Deno.test("verifyCommand.run executes end-to-end against an in-process WebSocket CDP endpoint", async () => {
  const ac = new AbortController();
  const { promise, resolve } = Promise.withResolvers<number>();
  const srv = Deno.serve(
    { port: 0, hostname: "127.0.0.1", signal: ac.signal, onListen: ({ port }) => resolve(port) },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = (e) => {
        const msg = JSON.parse(String(e.data)) as {
          id: number;
          method: string;
          params?: { expression?: string };
        };
        if (msg.method === "Page.navigate") {
          socket.send(JSON.stringify({ id: msg.id, result: {} }));
          socket.send(JSON.stringify({ method: "Page.loadEventFired", params: {} }));
          return;
        }
        if (msg.method === "Runtime.evaluate") {
          const expr = msg.params?.expression ?? "";
          const value = expr.includes("safe-area-inset-top") ? makeSnapshot([]) : true;
          socket.send(JSON.stringify({ id: msg.id, result: { result: { value } } }));
          return;
        }
        socket.send(JSON.stringify({ id: msg.id, result: {} }));
      };
      return response;
    },
  );
  const port = await promise;
  const printed: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => printed.push(args.map(String).join(" "));
  try {
    await verifyCommand.run(
      makeVerifyCtx(["/"], {
        "cdp-url": `ws://127.0.0.1:${port}/devtools/page/1`,
        widths: "390",
        modes: "light",
        "text-scale": "1",
      }),
    );
    assertStringIncludes(printed.join("\n"), "denext verify: PASS");
  } finally {
    console.log = origLog;
    ac.abort();
    await srv.finished;
  }
});
