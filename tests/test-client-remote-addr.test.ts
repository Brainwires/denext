// `createTestClient({ remoteAddr })`: a request handed to a handler in-process has no socket, so
// `clientIp()` answered `undefined` under `createTestApp` and per-address code (rate limits, auth
// budgets, an allow-list) could not be tested. The option records the peer address on each
// request the way denext's server loop records `Deno.serve`'s `info.remoteAddr`; a request's own
// `remoteAddr` overrides it.

import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { createTestApp, createTestClient } from "../src/testing/mod.ts";
import { remoteAddrOf } from "../src/server/remote-addr.ts";
import { watchTests } from "./helpers/watchdog.ts";

// The createTestApp case crawls the app's graph with `deno info` in this process: a stall fails
// the test naming the open subprocess, instead of holding the CI job.
watchTests(900_000);

/** Echoes the peer address the request carries; `/hop` redirects to `/` first. */
const echo = (request: Request): Response =>
  new URL(request.url).pathname === "/hop"
    ? new Response(null, { status: 302, headers: { location: "/" } })
    : Response.json({ peer: remoteAddrOf(request) ?? null });

Deno.test("createTestClient: remoteAddr is every request's socket peer", async () => {
  const client = createTestClient(echo, { remoteAddr: "203.0.113.7" });
  assertEquals((await client.get("/")).json(), { peer: "203.0.113.7" });
  assertEquals((await client.post("/", { form: { a: "1" } })).json(), { peer: "203.0.113.7" });
});

Deno.test("createTestClient: a request's remoteAddr overrides the client's, followed redirects too", async () => {
  const client = createTestClient(echo, { remoteAddr: "203.0.113.7", followRedirects: true });
  assertEquals((await client.get("/", { remoteAddr: "2001:db8::1" })).json(), {
    peer: "2001:db8::1",
  });
  const hopped = await client.get("/hop", { remoteAddr: "198.51.100.2" });
  assertEquals(hopped.redirects.length, 1);
  assertEquals(hopped.json(), { peer: "198.51.100.2" });
  // The next request is back on the client's address.
  assertEquals((await client.get("/")).json(), { peer: "203.0.113.7" });
});

Deno.test("createTestClient: without remoteAddr there is no peer, as for any in-process call", async () => {
  const client = createTestClient(echo);
  assertEquals((await client.get("/")).json(), { peer: null });
  assertEquals((await client.get("/", { remoteAddr: "::1" })).json(), { peer: "::1" });
});

Deno.test("createTestClient: remoteAddr must be an IP address", async () => {
  for (const bad of ["localhost", "203.0.113", "1.2.3.256", "", "http://1.2.3.4"]) {
    assertThrows(
      () => createTestClient(echo, { remoteAddr: bad }),
      TypeError,
      "remoteAddr must be an IPv4 or IPv6 address",
    );
  }
  const client = createTestClient(echo);
  let error: unknown;
  await client.get("/", { remoteAddr: "example.com" }).catch((e) => error = e);
  assertEquals((error as Error).name, "TypeError");
  assertEquals(
    (error as Error).message,
    'createTestClient: init.remoteAddr must be an IPv4 or IPv6 address, got "example.com"',
  );
});

Deno.test("createTestApp + remoteAddr: clientIp() answers the address in a route handler", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_test_client_ip_" });
  const server = new URL("../src/server/mod.ts", import.meta.url).href;
  try {
    await Deno.mkdir(join(dir, "app", "api", "ip"), { recursive: true });
    await Deno.writeTextFile(
      join(dir, "app", "api", "ip", "route.ts"),
      `import { clientIp } from "${server}";
export function GET() { return Response.json({ ip: clientIp() ?? null }); }
`,
    );
    await using app = await createTestApp(dir, { jobs: false, services: false });
    const client = createTestClient(app, { remoteAddr: "203.0.113.7" });
    assertEquals((await client.get("/api/ip")).json(), { ip: "203.0.113.7" });
    assertEquals((await client.get("/api/ip", { remoteAddr: "2001:db8::2" })).json(), {
      ip: "2001:db8::2",
    });
    assertEquals((await createTestClient(app).get("/api/ip")).json(), { ip: null });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
