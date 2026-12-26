// Wave 6 regression tests — `src/utils/**`, `src/verify/**`, `src/updates/**` (U1–U5).

import { assert, assertEquals, assertRejects } from "@std/assert";
import { createRoot, flushSync, setDocument } from "../src/client/reconciler.ts";
import { h } from "../src/jsx/jsx-runtime.ts";
import { makeDom } from "./helpers/dom.ts";
import { useFile } from "../src/utils/use-opfs.ts";
import { useLocalStorage } from "../src/utils/use-storage.ts";
import { readCapped, TIMED_OUT } from "../src/utils/read-capped.ts";
import { type VerifyCdpClient, verifyMatrix } from "../src/verify/cdp.ts";
import { applyUpdates, checkForUpdates } from "../src/updates/mod.ts";
import { resetWebUpdatesForTesting } from "../src/updates/web.ts";
import { resetDesktopBridgeForTesting } from "../src/desktop/bridge-client.ts";
import { createFakeDesktopRuntime } from "./helpers/desktop-fake-runtime.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

async function flush(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    flushSync();
  }
}

// ── U1: OPFS useFile switching path → bare handle cannot delete previous file ─

Deno.test("U1: useFile switching from path to bare handle clears parentRef and refuses remove()", async () => {
  const g = globalThis as Any;
  const origStorage = Object.getOwnPropertyDescriptor(g.navigator, "storage");
  const removed: string[] = [];
  let aborted = false;

  const makeFile = (name: string, failWrite = false) => ({
    kind: "file" as const,
    name,
    getFile: () => Promise.resolve({ text: () => Promise.resolve(`content:${name}`) }),
    createWritable: () =>
      Promise.resolve({
        write: () => (failWrite ? Promise.reject(new Error("disk full")) : Promise.resolve()),
        close: () => Promise.resolve(),
        abort: () => {
          aborted = true;
          return Promise.resolve();
        },
      }),
  });

  const fileA = makeFile("a.txt");
  const bareB = makeFile("b.txt", true);
  const rootDir = {
    kind: "directory" as const,
    name: "",
    getFileHandle: (name: string) =>
      name === "a.txt" ? Promise.resolve(fileA) : Promise.reject(new Error("NotFound")),
    removeEntry: (name: string) => {
      removed.push(name);
      return Promise.resolve();
    },
  };

  Object.defineProperty(g.navigator, "storage", {
    configurable: true,
    value: { getDirectory: () => Promise.resolve(rootDir) },
  });

  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const root = createRoot(container as Any);
  let latest!: ReturnType<typeof useFile>;

  function Probe(props: { target: string | Any }) {
    latest = useFile(props.target);
    return h("span", null, String(latest.data ?? ""));
  }

  try {
    root.render(h(Probe, { target: "a.txt" }));
    flushSync();
    await flush();
    assertEquals(latest.data, "content:a.txt");

    // Switch to a bare handle — parentRef must be cleared synchronously.
    root.render(h(Probe, { target: bareB }));
    flushSync();

    // remove() must throw instead of deleting "a.txt"!
    await assertRejects(() => latest.remove(), Error, "needs a path");
    assertEquals(removed, [], "previous file a.txt must never be deleted");

    // Failing write() must call writable.abort() to release the OPFS lock.
    await assertRejects(() => latest.write("fail"), Error, "disk full");
    assert(aborted, "writable.abort() must be called when write() fails");
  } finally {
    root.unmount();
    flushSync();
    if (origStorage) Object.defineProperty(g.navigator, "storage", origStorage);
  }
});

// ── U2: useStorage key switch + localStorage.clear() ──────────────────────────

Deno.test("U2: useLocalStorage resets on switch to unset key and handles localStorage.clear()", async () => {
  const g = globalThis as Any;
  const origStorage = Object.getOwnPropertyDescriptor(g, "localStorage");
  const store = new Map<string, string>([["userA", JSON.stringify("alice")]]);
  const fakeStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  };
  Object.defineProperty(g, "localStorage", { configurable: true, value: fakeStorage });

  const { doc, container } = makeDom();
  setDocument(doc as Any);
  const root = createRoot(container as Any);
  let latest!: ReturnType<typeof useLocalStorage<string>>;

  function Probe(props: { k: string }) {
    latest = useLocalStorage(props.k, "guest");
    return h("span", null, latest[0]);
  }

  try {
    root.render(h(Probe, { k: "userA" }));
    flushSync();
    await flush(3);
    assertEquals(latest[0], "alice");

    // Switch key to unset "userB" — must immediately reset to "guest", never leak "alice".
    root.render(h(Probe, { k: "userB" }));
    flushSync();
    await flush(3);
    assertEquals(latest[0], "guest");

    // Switch back to "userA" and simulate cross-tab localStorage.clear() (`event.key === null`).
    root.render(h(Probe, { k: "userA" }));
    flushSync();
    await flush(3);
    assertEquals(latest[0], "alice");

    const ev = new Event("storage") as Any;
    ev.key = null;
    ev.newValue = null;
    ev.storageArea = fakeStorage;
    g.dispatchEvent(ev);
    await flush(3);
    assertEquals(latest[0], "guest", "localStorage.clear() (key === null) must reset value");
  } finally {
    root.unmount();
    flushSync();
    if (origStorage) Object.defineProperty(g, "localStorage", origStorage);
    else delete g.localStorage;
  }
});

// ── U3: readCapped timer cleanup + lock release ───────────────────────────────

Deno.test("U3: readCapped cleans up timer and releases body reader lock on abort/cap", async () => {
  const ac = new AbortController();
  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode("hello"));
    },
  });
  const req = new Request("http://app.test/", { method: "POST", body, signal: ac.signal });
  ac.abort();
  const out = await readCapped(req, 1024, { totalMs: 60_000, idleMs: 15_000 });
  assertEquals(out, TIMED_OUT);
  assertEquals(req.body?.locked, false, "reader lock must be released in finally");
});

// ── U4: verifyMatrix cancels load waiter on nav error & restores emulation ────

Deno.test("U4: verifyMatrix cancels Page.loadEventFired waiter on nav error and restores emulation", async () => {
  let loadWaitAborted = false;
  const calls: string[] = [];
  const client: VerifyCdpClient = {
    send<T = Record<string, unknown>>(method: string): Promise<T> {
      calls.push(method);
      if (method === "Page.navigate") {
        return Promise.resolve({ errorText: "net::ERR_CONNECTION_REFUSED" } as T);
      }
      return Promise.resolve({} as T);
    },
    once(_event: string, signal?: AbortSignal): Promise<unknown> {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          loadWaitAborted = true;
          reject(new Error("aborted"));
        }, { once: true });
      });
    },
  };

  await assertRejects(
    () => verifyMatrix(client, { urls: ["http://127.0.0.1:1/"] }),
    Error,
    "ERR_CONNECTION_REFUSED",
  );
  assert(loadWaitAborted, "load waiter must be aborted when Page.navigate returns errorText");
  assert(
    calls.includes("Emulation.clearDeviceMetricsOverride"),
    "must clear device metrics in finally",
  );
  assert(calls.includes("Emulation.setEmulatedMedia"), "must clear emulated media on failure");
});

// ── U5: updates fallback, single-flight, and per-URL web baseline ─────────────

Deno.test("U5: desktop applyDesktop falls back to UI overlay if app download fails", async () => {
  const downloads: string[] = [];
  const rt = createFakeDesktopRuntime({
    updates: {
      check: () => ({
        ui: { state: "available", version: "ui-2", required: false, notes: null },
        app: { state: "available", version: "2.0.0", required: false, notes: null },
      }),
      download: (args) => {
        const target = (args as { target: string }).target;
        downloads.push(target);
        if (target === "app") throw { code: "network", message: "app download failed" };
        return { state: "ready", version: "ui-2" };
      },
      apply: () => ({ quitting: false, restartRequired: true }),
    },
  });
  const restore = rt.install();
  try {
    const res = await applyUpdates();
    assertEquals(downloads, ["app", "ui"], "must fall back to UI update when app fails");
    assertEquals(res.applied.map((u) => u.target), ["ui"]);
    assertEquals(res.restartRequired, true);
    assertEquals(res.failures.map((f) => f.target), ["app"]);
  } finally {
    resetDesktopBridgeForTesting();
    restore();
  }
});

Deno.test("U5: applyUpdates enforces single-flight guard and web baselines are per versionUrl", async () => {
  resetWebUpdatesForTesting();
  // Two distinct versionUrls should maintain separate baselines.
  const c1 = {
    web: {
      versionUrl: "/v1.json",
      fetch: (() => Promise.resolve(Response.json({ version: "a" }))) as typeof fetch,
    },
  };
  const c2 = {
    web: {
      versionUrl: "/v2.json",
      fetch: (() => Promise.resolve(Response.json({ version: "b" }))) as typeof fetch,
    },
  };
  assertEquals((await checkForUpdates(c1)).available, false);
  assertEquals(
    (await checkForUpdates(c2)).available,
    false,
    "different versionUrl must have its own baseline",
  );

  // Single-flight guard: concurrent second applyUpdates returns busy.
  const gate = Promise.withResolvers<Response>();
  const first = applyUpdates({
    web: {
      versionUrl: "/slow.json",
      fetch: (() => gate.promise) as typeof fetch,
    },
  });
  const second = await applyUpdates({
    web: {
      versionUrl: "/slow.json",
      fetch: (() => Promise.resolve(Response.json({ version: "x" }))) as typeof fetch,
    },
  });
  assertEquals(second.failures[0]?.code, "busy");
  gate.resolve(Response.json({ version: "x" }));
  await first;
});
