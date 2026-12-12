// Content blocking in embedded web views (src/desktop/webview-content-rules.ts,
// caps/webview-content-rules.ts, caps/webview.ts, caps/window.ts, app-windows.ts) over a fake
// `Deno.desktop.contentRules`: the `contentBlocking` / `contentBlockedCount` capability flags from
// the runtime's bits and members; each call's arguments checked and mapped (a handle or a string /
// number id to the runtime's view id, a single host to a list, `null` passed on); a page reaching
// only the views it made; `unsupported` without the runtime (counts `null`, actions `[]`); the
// runtime's errors mapped with a refused list's `ruleIndex`; desktop.ts's window refs; and the
// page side end to end over the fake bridge.

import { assert, assertEquals, assertRejects } from "@std/assert";
import { createWindowController } from "../src/desktop/caps/window.ts";
import { type DesktopCapCtx, DesktopCapError } from "../src/desktop/extension.ts";
import type { DesktopAppApi } from "../src/desktop/launch-events.ts";
import { setUpDesktopWindows } from "../src/desktop/app-windows.ts";
import {
  allowContentRulesSite,
  compileContentRules,
  contentBlockedCount,
  contentRuleActions,
  createWebView,
  removeContentRules,
  setContentRules,
  setPartitionContentRules,
  webViewCapabilities,
} from "../src/desktop/window.ts";
import { resetWebViewsForTesting } from "../src/desktop/webview.ts";
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import { isDesktopBridgeError } from "../src/desktop/client.ts";
import { createFakeDesktopRuntime, type FakeMethod } from "./helpers/desktop-fake-runtime.ts";

/** The runtime's WebViewError (a refused list's carries `ruleIndex`). */
class FakeWebViewError extends Error {
  constructor(readonly code: string, message: string, readonly ruleIndex?: number) {
    super(message);
  }
}

/** A runtime web view (only what creating and closing one needs). */
class FakeView extends EventTarget {
  static next = 200;
  readonly id = FakeView.next++;
  closed = false;
  constructor(readonly options: Record<string, unknown>) {
    super();
  }
  setBounds() {}
  setVisible() {}
  navigate() {}
  back() {}
  forward() {}
  reload() {}
  stop() {}
  focus() {}
  state() {
    return {};
  }
  capture() {
    return Promise.resolve(new Uint8Array());
  }
  evaluate() {
    return Promise.resolve(null);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.dispatchEvent(new CustomEvent("closed", { detail: {} }));
  }
}

/** `Deno.desktop.contentRules`, recording each call; `fail` makes a call throw / reject. */
function fakeRules(opts: { fail?: Record<string, FakeWebViewError>; count?: unknown } = {}) {
  const calls: unknown[][] = [];
  const failing = (name: string) => {
    const err = opts.fail?.[name];
    if (err) throw err;
  };
  const rules = {
    compile: (identifier: string, json: string) => {
      calls.push(["compile", identifier, json]);
      try {
        failing("compile");
      } catch (err) {
        return Promise.reject(err);
      }
      return Promise.resolve({ unenforced: ["block-cookies", "bogus", "block-cookies"] });
    },
    remove: (identifier: string) => {
      calls.push(["remove", identifier]);
      try {
        failing("remove");
      } catch (err) {
        return Promise.reject(err);
      }
      return Promise.resolve();
    },
    set: (webviewId: number, identifiers: string[] | null) => {
      calls.push(["set", webviewId, identifiers]);
      failing("set");
    },
    setForPartition: (partition: string, identifiers: string[]) => {
      calls.push(["setForPartition", partition, identifiers]);
      failing("setForPartition");
    },
    allowSites: (webviewId: number, hosts: string[]) => {
      calls.push(["allowSites", webviewId, hosts]);
      failing("allowSites");
    },
    blockedCount: (webviewId: number) => {
      calls.push(["blockedCount", webviewId]);
      return "count" in opts ? opts.count : 3;
    },
    actions: () => ["block", "css-display-none", "nope"],
  };
  return { rules, calls };
}

const CAPS = {
  supported: true,
  engine: "webview2",
  capture: true,
  evaluate: true,
  contentBlocking: true,
  contentBlockedCount: true,
};
const BOUNDS = { x: 0, y: 0, width: 10, height: 10 };

/** A window controller over a fake window; `rules` is `Deno.desktop.contentRules` (none: null). */
function controller(opts: {
  caps?: Record<string, unknown>;
  rules?: ReturnType<typeof fakeRules> | null;
} = {}) {
  const made: FakeView[] = [];
  const fake = opts.rules === null ? undefined : opts.rules ?? fakeRules();
  const win = Object.assign(new EventTarget(), {
    createWebView: (o: Record<string, unknown>) => {
      const v = new FakeView(o);
      made.push(v);
      return v;
    },
  });
  const emits: Array<{ event: string; data: unknown }> = [];
  const c = createWindowController({
    window: win,
    api: {
      webViewCapabilities: () => opts.caps ?? CAPS,
      ...(fake ? { contentRules: fake.rules } : {}),
    } as unknown as DesktopAppApi,
    emit: (_cap, event, data) => void emits.push({ event, data }),
    exit: () => {},
    webViewClass: FakeView,
    appOrigins: () => [],
  });
  const call = async (method: string, args: unknown) =>
    await c.capability.methods[method].handler(args, {} as DesktopCapCtx);
  return { c, call, made, emits, calls: fake?.calls ?? [] };
}

/** The DesktopCapError a call rejects with. */
async function rejection(fn: () => unknown): Promise<DesktopCapError> {
  try {
    await fn();
  } catch (err) {
    assert(err instanceof DesktopCapError, `not a DesktopCapError: ${err}`);
    return err;
  }
  throw new Error("expected a rejection");
}

// ---------------------------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------------------------

Deno.test("content rules: contentBlocking and contentBlockedCount from the runtime's bits and members", async () => {
  const flags = async (c: ReturnType<typeof controller>) => {
    const caps = await c.call("webViewCapabilities", {}) as Record<string, unknown>;
    return [caps.contentBlocking, caps.contentBlockedCount];
  };
  assertEquals(await flags(controller()), [true, true]);
  // The count's bit off: blocking still works, nothing is counted.
  assertEquals(await flags(controller({ caps: { ...CAPS, contentBlockedCount: false } })), [
    true,
    false,
  ]);
  // The blocking bit off: neither, whatever the count's bit says.
  assertEquals(await flags(controller({ caps: { ...CAPS, contentBlocking: false } })), [
    false,
    false,
  ]);
  // No `Deno.desktop.contentRules`, or one missing a member: neither.
  assertEquals(await flags(controller({ rules: null })), [false, false]);
  const partial = fakeRules();
  delete (partial.rules as Partial<typeof partial.rules>).allowSites;
  assertEquals(await flags(controller({ rules: partial })), [false, false]);
  // No web views at all: neither.
  assertEquals(await flags(controller({ caps: { ...CAPS, supported: false } })), [false, false]);
});

// ---------------------------------------------------------------------------------------------
// The page's calls on the wire
// ---------------------------------------------------------------------------------------------

Deno.test("content rules: compile, remove and the partition's lists are checked and mapped", async () => {
  const ctl = controller();
  assertEquals(
    await ctl.call("contentRulesCompile", { identifier: "ads", json: "[]" }),
    { unenforced: ["block-cookies"] },
  );
  assertEquals(await ctl.call("contentRulesRemove", { identifier: "ads" }), null);
  assertEquals(
    await ctl.call("contentRulesSetPartition", {
      partition: "persist:browser",
      identifiers: ["ads", "trackers"],
    }),
    null,
  );
  assertEquals(
    await ctl.call("contentRulesSetPartition", { partition: "webview:default", identifiers: [] }),
    null,
  );
  assertEquals(ctl.calls, [
    ["compile", "ads", "[]"],
    ["remove", "ads"],
    ["setForPartition", "persist:browser", ["ads", "trackers"]],
    ["setForPartition", "webview:default", []],
  ]);
  // Refused before the runtime: a bad identifier, a non-string list, a duplicate, over 16.
  const bad: Array<[string, unknown]> = [
    ["contentRulesCompile", { identifier: "-ads", json: "[]" }],
    ["contentRulesCompile", { identifier: "ads", json: [] }],
    ["contentRulesCompile", { identifier: "a".repeat(65), json: "[]" }],
    ["contentRulesRemove", { identifier: "" }],
    ["contentRulesSetPartition", { partition: "p", identifiers: ["a", "a"] }],
    ["contentRulesSetPartition", { partition: "p", identifiers: "a" }],
    ["contentRulesSetPartition", { partition: "p", identifiers: null }],
    [
      "contentRulesSetPartition",
      { partition: "p", identifiers: Array.from({ length: 17 }, (_, i) => `l${i}`) },
    ],
    ["contentRulesSetPartition", { partition: "bad partition", identifiers: [] }],
  ];
  for (const [method, args] of bad) {
    const err = await rejection(() => ctl.call(method, args));
    assertEquals(err.code, "validation", `${method} ${JSON.stringify(args).slice(0, 80)}`);
  }
  assertEquals(ctl.calls.length, 4, "nothing refused reached the runtime");
});

Deno.test("content rules: a page applies lists to the views it made, by id; a single host is a list", async () => {
  const ctl = controller();
  const { id } = await ctl.call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  const runtimeId = ctl.made[0].id;
  assertEquals(id, String(runtimeId));
  await ctl.call("contentRulesSet", { id, identifiers: ["ads"] });
  await ctl.call("contentRulesSet", { id, identifiers: null });
  await ctl.call("contentRulesAllowSites", { id, hosts: "example.org" });
  await ctl.call("contentRulesAllowSites", { id, hosts: ["a.example", "*.b.example"] });
  await ctl.call("contentRulesAllowSites", { id, hosts: [] });
  assertEquals(await ctl.call("contentBlockedCount", { id }), 3);
  assertEquals(await ctl.call("contentRuleActions", {}), ["block", "css-display-none"]);
  assertEquals(ctl.calls, [
    ["set", runtimeId, ["ads"]],
    ["set", runtimeId, null],
    ["allowSites", runtimeId, ["example.org"]],
    ["allowSites", runtimeId, ["a.example", "*.b.example"]],
    ["allowSites", runtimeId, []],
    ["blockedCount", runtimeId],
  ]);
  // A view the page did not make (or that closed): closed, and its count null.
  for (const other of ["999", String(runtimeId + 1)]) {
    const err = await rejection(() => ctl.call("contentRulesSet", { id: other, identifiers: [] }));
    assertEquals(err.code, "closed");
    assertEquals(await ctl.call("contentBlockedCount", { id: other }), null);
  }
  const notId = await rejection(() => ctl.call("contentRulesSet", { id: 5, identifiers: [] }));
  assertEquals(notId.code, "validation");
  // desktop.ts's view is not the page's.
  const backend = await ctl.c.createWebView({ url: "https://b.example", bounds: BOUNDS });
  const err = await rejection(() =>
    ctl.call("contentRulesAllowSites", { id: backend.id, hosts: [] })
  );
  assertEquals(err.code, "closed");
  // Hosts refused before the runtime.
  for (const hosts of [[1], [""], "", null, Array.from({ length: 1025 }, () => "a.example")]) {
    const e = await rejection(() => ctl.call("contentRulesAllowSites", { id, hosts }));
    assertEquals(e.code, "validation");
  }
  // A count the runtime can't give (null, or a negative) is null.
  const uncounted = controller({ rules: fakeRules({ count: null }) });
  const made = await uncounted.call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  assertEquals(await uncounted.call("contentBlockedCount", { id: made.id }), null);
  // The count's bit off: null without asking the runtime.
  const noCount = controller({ caps: { ...CAPS, contentBlockedCount: false } });
  const own = await noCount.call("webViewCreate", {
    options: { url: "https://a.example", bounds: BOUNDS },
  }) as { id: string };
  assertEquals(await noCount.call("contentBlockedCount", { id: own.id }), null);
  assertEquals(noCount.calls, []);
});

Deno.test("content rules: unsupported without the runtime's content blocking; counts null, actions []", async () => {
  for (
    const ctl of [
      controller({ rules: null }),
      controller({ caps: { ...CAPS, contentBlocking: false } }),
    ]
  ) {
    const { id } = await ctl.call("webViewCreate", {
      options: { url: "https://a.example", bounds: BOUNDS },
    }) as { id: string };
    const calls: Array<[string, unknown]> = [
      ["contentRulesCompile", { identifier: "ads", json: "[]" }],
      ["contentRulesRemove", { identifier: "ads" }],
      ["contentRulesSet", { id, identifiers: ["ads"] }],
      ["contentRulesSetPartition", { partition: "p", identifiers: [] }],
      ["contentRulesAllowSites", { id, hosts: ["a.example"] }],
    ];
    for (const [method, args] of calls) {
      const err = await rejection(() => ctl.call(method, args));
      assertEquals([err.code, err.status], ["unsupported", 501], method);
    }
    assertEquals(await ctl.call("contentBlockedCount", { id }), null);
    assertEquals(await ctl.call("contentRuleActions", {}), []);
    assertEquals(ctl.calls, [], "the runtime was never called");
  }
});

Deno.test("content rules: the runtime's errors are mapped; a refused list keeps its ruleIndex", async () => {
  const cases: Array<[string, FakeWebViewError, string]> = [
    ["compile", new FakeWebViewError("invalid", "rule 2: unknown field", 2), "validation"],
    ["compile", new FakeWebViewError("limit", "64 lists"), "limit"],
    ["compile", new FakeWebViewError("failed", "engine"), "failed"],
    ["remove", new FakeWebViewError("invalid", "no list"), "validation"],
    ["set", new FakeWebViewError("closed", "gone"), "closed"],
    ["allowSites", new FakeWebViewError("invalid", "not a domain"), "validation"],
  ];
  for (const [name, error, code] of cases) {
    const ctl = controller({ rules: fakeRules({ fail: { [name]: error } }) });
    const { id } = await ctl.call("webViewCreate", {
      options: { url: "https://a.example", bounds: BOUNDS },
    }) as { id: string };
    const args: Record<string, [string, unknown]> = {
      compile: ["contentRulesCompile", { identifier: "ads", json: "[{}]" }],
      remove: ["contentRulesRemove", { identifier: "ads" }],
      set: ["contentRulesSet", { id, identifiers: ["ads"] }],
      allowSites: ["contentRulesAllowSites", { id, hosts: ["x"] }],
    };
    const err = await rejection(() => ctl.call(...args[name]));
    assertEquals(err.code, code, `${name} ${error.code}`);
    assertEquals(err.data, error.ruleIndex === undefined ? undefined : { ruleIndex: 2 });
    assert(!err.message.includes("[{}]"), "the list never reaches an error");
  }
});

// ---------------------------------------------------------------------------------------------
// desktop.ts's window refs
// ---------------------------------------------------------------------------------------------

Deno.test("content rules: desktop.ts's window refs take a handle or an id; readers answer synchronously", async () => {
  const fake = fakeRules();
  const made: FakeView[] = [];
  const win = Object.assign(new EventTarget(), {
    setTitle() {},
    createWebView: (o: Record<string, unknown>) => {
      const v = new FakeView(o);
      made.push(v);
      return v;
    },
  });
  const api = Object.assign(new EventTarget(), {
    quitOnLastWindowClosed: true,
    screens: () => [],
    webViewCapabilities: () => CAPS,
    contentRules: fake.rules,
  }) as unknown as DesktopAppApi;
  const s = setUpDesktopWindows({
    window: win,
    api,
    emit: () => {},
    wantsTray: false,
    os: "darwin",
    exit: () => {},
    warn: () => {},
    appSettings: { keepAlive: true },
    runtimeVersion: "3.0.0-denext.44",
    webViews: { limit: 4, allowedOrigins: null },
    appOrigins: () => ["https://app.example"],
  });
  s.install();
  const main = s.windows.get("main")!;
  const view = await main.createWebView({ url: "https://a.example", bounds: BOUNDS });
  const n = made[0].id;
  assertEquals(await main.compileContentRules("ads", "[]"), { unenforced: ["block-cookies"] });
  await main.setContentRules(view, ["ads"]);
  await main.setContentRules(view.id, null);
  await main.setContentRules(n, []);
  await main.setPartitionContentRules("persist:browser", ["ads"]);
  await main.allowContentRulesSite(view, "example.org");
  await main.allowContentRulesSite(String(n), ["a.example", "b.example"]);
  await main.removeContentRules("ads");
  const count = main.contentBlockedCount(view);
  assertEquals(count, 3, "a number, not a promise");
  assertEquals(main.contentRuleActions(), ["block", "css-display-none"]);
  assertEquals(fake.calls, [
    ["compile", "ads", "[]"],
    ["set", n, ["ads"]],
    ["set", n, null],
    ["set", n, []],
    ["setForPartition", "persist:browser", ["ads"]],
    ["allowSites", n, ["example.org"]],
    ["allowSites", n, ["a.example", "b.example"]],
    ["remove", "ads"],
    ["blockedCount", n],
  ]);
  // Not a view id: validation for a call, null for a count.
  for (const target of ["", "abc", 0, -1, 1.5, "01", {} as never]) {
    await assertRejects(() => main.setContentRules(target, []), DesktopCapError, "webView");
    assertEquals(main.contentBlockedCount(target), null);
  }
  await assertRejects(() => main.setContentRules(view, ["a", "a"]), DesktopCapError, "twice");
});

// ---------------------------------------------------------------------------------------------
// Page side, end to end through the fake bridge to a real controller
// ---------------------------------------------------------------------------------------------

type Rt = ReturnType<typeof createFakeDesktopRuntime>;

const WIRE = [
  "webViewCapabilities",
  "webViewCreate",
  "webViewCall",
  "contentRulesCompile",
  "contentRulesRemove",
  "contentRulesSet",
  "contentRulesSetPartition",
  "contentRulesAllowSites",
  "contentBlockedCount",
  "contentRuleActions",
];

/** A fake desktop window whose `window` capability's methods are a real controller's. */
async function inDesktop(
  fn: (rt: Rt, ctl: ReturnType<typeof controller>) => Promise<void>,
  opts: Parameters<typeof controller>[0] = {},
): Promise<void> {
  const ctl = controller(opts);
  const methods: Record<string, FakeMethod> = {};
  for (const name of WIRE) methods[name] = (args) => ctl.call(name, args);
  const rt = createFakeDesktopRuntime({ window: methods });
  const restore = rt.install();
  try {
    await fn(rt, ctl);
  } finally {
    resetWebViewsForTesting();
    resetDesktopBridgeForTesting();
    restore();
  }
}

Deno.test("content rules page: off desktop every call rejects unavailable, without a request", async () => {
  for (
    const call of [
      () => compileContentRules("ads", "[]"),
      () => removeContentRules("ads"),
      () => setContentRules("1", []),
      () => setPartitionContentRules("p", []),
      () => allowContentRulesSite("1", "a.example"),
      () => contentBlockedCount("1"),
      () => contentRuleActions(),
    ]
  ) {
    const err = await assertRejects(call);
    assert(isDesktopBridgeError(err) && err.code === "unavailable");
  }
  resetWebViewsForTesting();
});

Deno.test("content rules page: the calls on the wire, a handle mapped to its id", async () => {
  await inDesktop(async (rt, ctl) => {
    const caps = await webViewCapabilities();
    assertEquals([caps.contentBlocking, caps.contentBlockedCount], [true, true]);
    const view = await createWebView({ url: "https://a.example", bounds: BOUNDS });
    const n = ctl.made[0].id;
    assertEquals(await compileContentRules("ads", "[]"), { unenforced: ["block-cookies"] });
    await setContentRules(view, ["ads"]);
    await setContentRules(view.id, null);
    await setPartitionContentRules("persist:browser", ["ads"]);
    await allowContentRulesSite(view, "example.org");
    await allowContentRulesSite(n, ["a.example"]);
    assertEquals(await contentBlockedCount(view), 3);
    assertEquals(await contentRuleActions(), ["block", "css-display-none"]);
    await removeContentRules("ads");
    const wire = rt.calls
      .filter((c) => c.method.startsWith("content"))
      .map((c) => [c.method, c.args]);
    assertEquals(wire, [
      ["contentRulesCompile", { identifier: "ads", json: "[]" }],
      ["contentRulesSet", { id: view.id, identifiers: ["ads"] }],
      ["contentRulesSet", { id: view.id, identifiers: null }],
      ["contentRulesSetPartition", { partition: "persist:browser", identifiers: ["ads"] }],
      ["contentRulesAllowSites", { id: view.id, hosts: ["example.org"] }],
      ["contentRulesAllowSites", { id: String(n), hosts: ["a.example"] }],
      ["contentBlockedCount", { id: view.id }],
      ["contentRuleActions", {}],
      ["contentRulesRemove", { identifier: "ads" }],
    ]);
    assertEquals(ctl.calls.filter((c) => c[0] === "set" || c[0] === "allowSites"), [
      ["set", n, ["ads"]],
      ["set", n, null],
      ["allowSites", n, ["example.org"]],
      ["allowSites", n, ["a.example"]],
    ]);
    const bad = await assertRejects(() => setContentRules(view, ["-x"]));
    assert(isDesktopBridgeError(bad) && bad.code === "validation");
  });
});

Deno.test("content rules page: a refused list's ruleIndex reaches the page; unsupported without the runtime", async () => {
  await inDesktop(async () => {
    const err = await assertRejects(() => compileContentRules("ads", "[{}]"));
    assert(isDesktopBridgeError(err) && err.code === "validation");
    assertEquals(err.data, { ruleIndex: 0 });
  }, { rules: fakeRules({ fail: { compile: new FakeWebViewError("invalid", "bad", 0) } }) });
  await inDesktop(async () => {
    const caps = await webViewCapabilities();
    assertEquals([caps.contentBlocking, caps.contentBlockedCount], [false, false]);
    const err = await assertRejects(() => compileContentRules("ads", "[]"));
    assert(isDesktopBridgeError(err) && err.code === "unsupported");
    assertEquals(await contentRuleActions(), []);
    assertEquals(await contentBlockedCount("1"), null);
  }, { rules: null });
});
