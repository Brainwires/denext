// safeFetch's connect-time guard: on a runtime whose `Deno.createHttpClient` takes
// `denyAddresses`, the default pinned fetch goes through one cached client built with the
// address policy. A fake runtime (setRuntimeHttpForTesting) stands in for the real one, so no
// test here touches the network.

import { assert, assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import {
  DENY_ADDRESSES,
  makePinnedFetch,
  makeSafeFetch,
  type RuntimeHttp,
  type RuntimeHttpClient,
  safeFetch,
  SafeFetchError,
  setRuntimeHttpForTesting,
} from "../src/server/safe-fetch.ts";

interface FakeClient extends RuntimeHttpClient {
  options: Record<string, unknown>;
  closed: boolean;
}

interface FakeRuntime {
  runtime: RuntimeHttp;
  created: FakeClient[];
  calls: { url: URL; init: RequestInit & { client: RuntimeHttpClient } }[];
}

/**
 * A fake runtime. `denext: true` validates `denyAddresses` the way denext's Deno does (a
 * non-string entry is a TypeError); `false` ignores it, as a runtime without the option does.
 */
function fakeRuntime(
  opts: {
    denext: boolean;
    respond?: (url: URL, init: RequestInit) => Promise<Response>;
  },
): FakeRuntime {
  const created: FakeClient[] = [];
  const calls: FakeRuntime["calls"] = [];
  const runtime: RuntimeHttp = {
    createHttpClient: (options) => {
      const deny = options.denyAddresses;
      if (opts.denext && Array.isArray(deny) && deny.some((e) => typeof e !== "string")) {
        throw new TypeError("Invalid value for 'denyAddresses' option: entry 0 is not a string");
      }
      const client: FakeClient = {
        options,
        closed: false,
        close() {
          this.closed = true;
        },
      };
      created.push(client);
      return client;
    },
    fetch: (url, init) => {
      calls.push({ url, init });
      return (opts.respond ?? (() => Promise.resolve(new Response("ok"))))(url, init);
    },
  };
  return { runtime, created, calls };
}

/** Run `fn` with `fake` installed, restoring the live runtime afterwards. */
async function withRuntime(fake: RuntimeHttp, fn: () => Promise<void>): Promise<void> {
  setRuntimeHttpForTesting(fake);
  try {
    await fn();
  } finally {
    setRuntimeHttpForTesting();
  }
}

/** The runtime's refusal: `TypeError("fetch failed")` whose cause carries the code. */
function deniedError(): TypeError {
  const cause = Object.assign(
    new Error("address 10.0.0.5 is denied by 10.0.0.0/8"),
    { code: "ERR_ADDRESS_DENIED" },
  );
  return new TypeError("fetch failed", { cause });
}

Deno.test("DENY_ADDRESSES carries every userland range as a CIDR plus the runtime presets", () => {
  for (
    const entry of [
      "0.0.0.0/8",
      "10.0.0.0/8",
      "127.0.0.0/8",
      "169.254.0.0/16",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "100.64.0.0/10",
      "198.18.0.0/15",
      "224.0.0.0/3",
      "fc00::/7",
      "fe80::/10",
      "ff00::/8",
      "64:ff9b:1::/48",
      "loopback",
      "private",
      "link-local",
      "metadata",
    ]
  ) assert(DENY_ADDRESSES.includes(entry), `${entry} is in the policy`);
  for (const entry of DENY_ADDRESSES) {
    assert(
      ["loopback", "private", "link-local", "metadata"].includes(entry) || /\/\d+$/.test(entry),
      `${entry} is a preset or a CIDR`,
    );
  }
});

Deno.test("safeFetch builds one denyAddresses client with the policy and sends through it", async () => {
  const fake = fakeRuntime({ denext: true });
  await withRuntime(fake.runtime, async () => {
    const res = await safeFetch("https://example.com/a");
    assertEquals(await res.text(), "ok");
    // The probe (refused with a TypeError) built nothing; the real client is the only one.
    assertEquals(fake.created.length, 1);
    assertEquals(fake.created[0].options.denyAddresses, [...DENY_ADDRESSES]);
    assertEquals(fake.created[0].options.userAgent, false, "safeFetch sends its own User-Agent");
    assertStrictEquals(fake.calls[0].init.client, fake.created[0]);
  });
});

Deno.test("safeFetch gives every request (each redirect hop too) its own client and closes it", async () => {
  let hop = 0;
  const fake = fakeRuntime({
    denext: true,
    respond: () =>
      Promise.resolve(
        hop++ === 0
          ? new Response(null, { status: 302, headers: { location: "https://cdn.example.com/b" } })
          : new Response("done"),
      ),
  });
  await withRuntime(fake.runtime, async () => {
    const first = await safeFetch("https://example.com/a");
    assertEquals(await first.text(), "done");
    await (await safeFetch("https://example.com/c")).body?.cancel();
    await (await makePinnedFetch()(new URL("https://example.com/d"), {})).body?.cancel();
    assertEquals(fake.calls.length, 4);
    assertEquals(fake.created.length, 4, "one client per request");
    fake.calls.forEach((call, i) => assertStrictEquals(call.init.client, fake.created[i]));
    assertEquals(fake.calls.map((c) => c.url.href), [
      "https://example.com/a",
      "https://cdn.example.com/b",
      "https://example.com/c",
      "https://example.com/d",
    ]);
    // Closed as soon as each body was read: nothing outlives the call (no leaked resource).
    for (const client of fake.created) assertEquals(client.closed, true);
  });
});

Deno.test("safeFetch maps the runtime's ERR_ADDRESS_DENIED to blocked-address", async () => {
  const fake = fakeRuntime({ denext: true, respond: () => Promise.reject(deniedError()) });
  await withRuntime(fake.runtime, async () => {
    const err = await assertRejects(
      () => safeFetch("https://rebinds.example/"),
      SafeFetchError,
      "rebinds.example resolves to a blocked address",
    );
    assertEquals(err.code, "blocked-address");
  });
});

Deno.test("safeFetch maps a runtime lookup failure to dns and other failures to network", async () => {
  const lookup = new TypeError("fetch failed", {
    cause: new Error("client error (Connect): dns error: failed to lookup address information"),
  });
  const reset = new TypeError("fetch failed", { cause: new Error("connection reset by peer") });
  let next: Error = lookup;
  const fake = fakeRuntime({ denext: true, respond: () => Promise.reject(next) });
  await withRuntime(fake.runtime, async () => {
    const dns = await assertRejects(() => safeFetch("https://nx.example/"), SafeFetchError);
    assertEquals(dns.code, "dns");
    next = reset;
    const net = await assertRejects(() => safeFetch("https://example.com/"), SafeFetchError);
    assertEquals(net.code, "network");
    assert(net.message.includes("connection reset by peer"), net.message);
  });
});

Deno.test("safeFetch still enforces allowedHosts on a redirect through the runtime client", async () => {
  const fake = fakeRuntime({
    denext: true,
    respond: () =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
      ),
  });
  await withRuntime(fake.runtime, async () => {
    const err = await assertRejects(
      () => safeFetch("https://good.example/", { allowedHosts: ["good.example"] }),
      SafeFetchError,
    );
    assertEquals(err.code, "host-not-allowed");
    assertEquals(fake.calls.length, 1, "the refused hop is never sent");
  });
});

Deno.test("an internal IP literal or localhost is refused before any client exists", async () => {
  const fake = fakeRuntime({ denext: true });
  await withRuntime(fake.runtime, async () => {
    for (const url of ["http://127.0.0.1/", "http://[::ffff:a00:5]/", "http://localhost:8080/"]) {
      const err = await assertRejects(() => safeFetch(url), SafeFetchError);
      assertEquals(err.code, "blocked-address", url);
    }
    assertEquals(fake.created.length, 0);
    assertEquals(fake.calls.length, 0);
  });
});

Deno.test("the runtime request carries safeFetch's headers and manual redirects", async () => {
  const fake = fakeRuntime({ denext: true });
  await withRuntime(fake.runtime, async () => {
    await (await safeFetch("https://example.com/p?q=1", {
      method: "post",
      body: "x=1",
      headers: { host: "evil.example", connection: "keep-alive", "x-custom": "1" },
    })).body?.cancel();
    await (await safeFetch("https://example.com/", { userAgent: false })).body?.cancel();
    const [post, bare] = fake.calls;
    const headers = new Headers(post.init.headers);
    assertEquals(post.init.method, "POST");
    assertEquals(post.init.redirect, "manual");
    assertEquals(new TextDecoder().decode(post.init.body as Uint8Array), "x=1");
    assertEquals(headers.get("user-agent"), "denext");
    assertEquals(headers.get("accept"), "*/*");
    assertEquals(headers.get("accept-encoding"), "identity");
    assertEquals(headers.get("x-custom"), "1");
    assertEquals(headers.get("host"), null, "managed headers are never forwarded");
    assertEquals(headers.get("connection"), null);
    assertEquals(new Headers(bare.init.headers).get("user-agent"), null, "userAgent: false");
  });
});

Deno.test("the runtime response is buffered under maxBytes", async () => {
  const fake = fakeRuntime({
    denext: true,
    respond: () =>
      Promise.resolve(
        new Response("0123456789", { headers: { "content-length": "10", "x-origin": "1" } }),
      ),
  });
  await withRuntime(fake.runtime, async () => {
    const res = await safeFetch("https://example.com/", { maxBytes: 10 });
    assertEquals(await res.text(), "0123456789");
    assertEquals(res.headers.get("x-origin"), "1");
    const err = await assertRejects(
      () => safeFetch("https://example.com/", { maxBytes: 4 }),
      SafeFetchError,
      "response too large",
    );
    assertEquals(err.code, "network");
  });
});

Deno.test("a runtime without denyAddresses falls back to the userland path", async () => {
  const fake = fakeRuntime({ denext: false });
  await withRuntime(fake.runtime, async () => {
    const ac = new AbortController();
    ac.abort();
    // A public literal needs no lookup; the pre-aborted signal stops the userland transport
    // before it connects, so nothing reaches the network.
    const err = await assertRejects(
      () => makePinnedFetch()(new URL("http://93.184.216.34/"), { signal: ac.signal }),
      SafeFetchError,
      "aborted",
    );
    assertEquals(err.code, "network");
    assertEquals(fake.calls.length, 0, "the runtime fetch is never used");
    assertEquals(fake.created.length, 1, "only the probe was built");
    assertEquals(fake.created[0].closed, true, "and closed again");
    // The answer is cached: a second request probes no more.
    await assertRejects(() =>
      makePinnedFetch()(new URL("http://93.184.216.34/"), { signal: ac.signal })
    );
    assertEquals(fake.created.length, 1);
  });
});

Deno.test("a runtime with no createHttpClient falls back to the userland path", async () => {
  const fake = fakeRuntime({ denext: true });
  await withRuntime({ fetch: fake.runtime.fetch }, async () => {
    const ac = new AbortController();
    ac.abort();
    await assertRejects(
      () => makePinnedFetch()(new URL("http://93.184.216.34/"), { signal: ac.signal }),
      SafeFetchError,
      "aborted",
    );
    assertEquals(fake.calls.length, 0);
  });
});

Deno.test("an injected transport, allowLocalIP or a GET with a body keeps the userland path", async () => {
  const fake = fakeRuntime({ denext: true });
  await withRuntime(fake.runtime, async () => {
    const transport = () =>
      Promise.resolve(new TextEncoder().encode("HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nhi"));
    const injected = makeSafeFetch({
      resolver: () => Promise.resolve(["93.184.216.34"]),
      transport,
    });
    assertEquals(await (await injected("https://example.com/")).text(), "hi");
    const ac = new AbortController();
    ac.abort();
    await assertRejects(() =>
      makePinnedFetch({ allowLocalIP: true })(new URL("http://127.0.0.1/"), { signal: ac.signal })
    );
    await assertRejects(() =>
      makePinnedFetch()(new URL("http://93.184.216.34/"), {
        method: "GET",
        body: "x",
        signal: ac.signal,
      })
    );
    assertEquals(fake.created.length, 0, "no client is built for any of them");
    assertEquals(fake.calls.length, 0);
  });
});

Deno.test("a probe client whose close throws still reads as a runtime without denyAddresses", async () => {
  const runtime: RuntimeHttp = {
    createHttpClient: () => ({
      close() {
        throw new Error("already closed");
      },
    }),
    fetch: () => Promise.reject(new Error("never called")),
  };
  await withRuntime(runtime, async () => {
    const ac = new AbortController();
    ac.abort();
    const err = await assertRejects(
      () => makePinnedFetch()(new URL("http://93.184.216.34/"), { signal: ac.signal }),
      SafeFetchError,
      "aborted",
    );
    assertEquals(err.code, "network");
  });
});

Deno.test("a runtime that takes denyAddresses but fails to build the client falls back to userland", async () => {
  let built = 0;
  const runtime: RuntimeHttp = {
    createHttpClient: (options) => {
      const deny = options.denyAddresses as unknown[];
      if (deny.some((e) => typeof e !== "string")) throw new TypeError("entry 0 is not a string");
      built++;
      throw new Error("no TLS roots");
    },
    fetch: () => Promise.reject(new Error("never called")),
  };
  await withRuntime(runtime, async () => {
    const ac = new AbortController();
    ac.abort();
    const err = await assertRejects(
      () => makePinnedFetch()(new URL("http://93.184.216.34/"), { signal: ac.signal }),
      SafeFetchError,
      "aborted",
    );
    assertEquals(err.code, "network");
    assertEquals(built, 1, "the client build was tried once");
  });
});

Deno.test("a SafeFetchError from the runtime fetch is passed through unchanged", async () => {
  const own = new SafeFetchError("bad-response", "made up by the runtime fake");
  const fake = fakeRuntime({ denext: true, respond: () => Promise.reject(own) });
  await withRuntime(fake.runtime, async () => {
    const err = await assertRejects(() => safeFetch("https://example.com/"), SafeFetchError);
    assertStrictEquals(err, own);
    assertEquals(fake.created[0].closed, true, "the client is closed after a failure too");
  });
});

Deno.test("a bodiless runtime status keeps no body; a client close that throws is ignored", async () => {
  const fake = fakeRuntime({
    denext: true,
    respond: (url) =>
      Promise.resolve(
        new Response(null, {
          status: url.pathname === "/304" ? 304 : 204,
          headers: { "x-k": "1" },
        }),
      ),
  });
  const runtime: RuntimeHttp = {
    createHttpClient: (options) => {
      const client = fake.runtime.createHttpClient!(options);
      return {
        close() {
          client.close();
          throw new Error("closed twice");
        },
      };
    },
    fetch: fake.runtime.fetch,
  };
  await withRuntime(runtime, async () => {
    for (const path of ["/204", "/304"]) {
      const res = await safeFetch(`https://example.com${path}`);
      assertEquals(res.status, path === "/204" ? 204 : 304);
      assertEquals(res.body, null, path);
      assertEquals(res.headers.get("x-k"), "1");
    }
    assertEquals(fake.created.length, 2);
    assert(fake.created.every((c) => c.closed), "each client was closed before close threw");
  });
});

Deno.test("the live runtime's createHttpClient serves the guard (no fake installed)", async () => {
  setRuntimeHttpForTesting();
  // `localhost.` is not caught by the literal check; the runtime (or the userland resolver on a
  // runtime without denyAddresses) refuses or fails it. Port 1: nothing listens there anyway.
  const err = await assertRejects(
    () => makePinnedFetch()(new URL("http://localhost.:1/"), {}),
    SafeFetchError,
  );
  assert(["blocked-address", "dns", "network"].includes(err.code), err.code);
});
