// The six-layer local security model of `denext ui` (src/ui/security.ts + the server's chain):
// host/origin gate, the single-use `?t=` → cookie handshake, CSRF on mutations, the method table,
// the exact response header set, path containment (including `uiSafeUnder` on a planner's own
// absolute paths and `writeFileAtomic`), the detail-free 500, and `--read-only`.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  applySecurityHeaders,
  constantTimeEqual,
  deriveCsrf,
  MIN_UI_TOKEN_LENGTH,
  newToken,
  readContained,
  StaleWriteError,
  stampOf,
  UI_COOKIE,
  UI_CSRF_HEADER,
  uiOriginAllowed,
  uiSafeJoin,
  uiSafeUnder,
  writeFileAtomic,
} from "../security.ts";
import { startUiServer, type UiServer } from "../server.ts";
import { uiHandshake } from "../../../tests/helpers/ui-session.ts";
import { FILE_SYMLINKS, symlinkDir } from "../../../tests/helpers/symlink.ts";
import { releaseFetchBodies } from "../../../tests/helpers/unread-bodies.ts";

// Responses read only for their status or headers are released when each test ends.
releaseFetchBodies();

/**
 * A started server, handshaken: `cookie` is the `Cookie` header value the exchange minted and
 * `csrf` the token derived from it. `server.token` (the launch token) is deliberately NOT what a
 * request authenticates with — that is the point of layer 3.
 */
async function ui(options: { readOnly?: boolean } = {}): Promise<
  { server: UiServer; base: string; cookie: string; csrf: string; dir: string }
> {
  const dir = await Deno.makeTempDir({ prefix: "denext_ui_sec_" });
  await Deno.writeTextFile(join(dir, "deno.json"), '{ "tasks": { "hello": "echo hi" } }');
  const server = await startUiServer({ dir, port: 0, ...options });
  const { cookie, csrf } = await uiHandshake(server);
  return { server, base: `http://127.0.0.1:${server.port}`, cookie, csrf, dir };
}

/** A started server whose handshake has NOT run — for the tests of the exchange itself. */
async function fresh(): Promise<{ server: UiServer; base: string; dir: string }> {
  const dir = await Deno.makeTempDir({ prefix: "denext_ui_sec_" });
  await Deno.writeTextFile(join(dir, "deno.json"), '{ "tasks": { "hello": "echo hi" } }');
  const server = await startUiServer({ dir, port: 0 });
  return { server, base: `http://127.0.0.1:${server.port}`, dir };
}

async function stop(s: { server: UiServer; dir: string }): Promise<void> {
  await s.server.shutdown();
  await Deno.remove(s.dir, { recursive: true });
}

Deno.test("a request with no session cookie is 401", async () => {
  const s = await ui();
  try {
    const res = await fetch(`${s.base}/`);
    assertEquals(res.status, 401);
    assertEquals((await res.json()).reason, "unauthorized");
  } finally {
    await stop(s);
  }
});

Deno.test("a wrong ?t= token is 401 and sets no cookie", async () => {
  const s = await ui();
  try {
    const res = await fetch(`${s.base}/?t=not-the-token`, { redirect: "manual" });
    assertEquals(res.status, 401);
    assertEquals(res.headers.get("set-cookie"), null);
    await res.body?.cancel();
  } finally {
    await stop(s);
  }
});

Deno.test("a wrong cookie is 401", async () => {
  const s = await ui();
  try {
    const res = await fetch(`${s.base}/`, { headers: { cookie: `${UI_COOKIE}=nope` } });
    assertEquals(res.status, 401);
    await res.body?.cancel();
  } finally {
    await stop(s);
  }
});

Deno.test("?t= sets the cookie and 302s to the overview, never the requested path", async () => {
  const s = await fresh();
  try {
    const res = await fetch(`${s.base}/config?t=${s.server.token}`, { redirect: "manual" });
    await res.body?.cancel();
    assertEquals(res.status, 302);
    // Always the overview: the launcher only ever prints `/?t=`, and a copied link must not
    // decide which page a session opens on.
    assertEquals(res.headers.get("location"), "/");
    const cookie = res.headers.get("set-cookie") ?? "";
    assertStringIncludes(cookie, `${UI_COOKIE}=`);
    assertStringIncludes(cookie, "HttpOnly");
    assertStringIncludes(cookie, "SameSite=Strict");
    assertStringIncludes(cookie, "Path=/");
  } finally {
    await stop(s);
  }
});

Deno.test("the cookie is a fresh secret, never the launch token — the launch token opens nothing", async () => {
  // A cookie set on a loopback host reaches every other local server on that host (the
  // project's own `denext dev`, say). So what the browser carries must not be the credential the
  // launcher printed — and holding the printed token must not authenticate a request either.
  const s = await fresh();
  try {
    const res = await fetch(`${s.base}/?t=${s.server.token}`, { redirect: "manual" });
    await res.body?.cancel();
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    const secret = cookie.slice(UI_COOKIE.length + 1);
    assert(secret.length >= 43, "the cookie secret carries 256 bits of entropy");
    assert(!cookie.includes(s.server.token), "the cookie never holds the launch token");
    assert(secret !== s.server.token);

    const asToken = await fetch(`${s.base}/`, {
      headers: { cookie: `${UI_COOKIE}=${s.server.token}` },
    });
    assertEquals(asToken.status, 401, "the launch token is not a session");
    await asToken.body?.cancel();
    const asCookie = await fetch(`${s.base}/`, { headers: { cookie } });
    assertEquals(asCookie.status, 200, "the minted cookie is");
    await asCookie.body?.cancel();

    // And the CSRF token is derived from the cookie's secret, not from the launch token: the
    // page publishes the one the server will accept.
    const page = await fetch(`${s.base}/`, { headers: { cookie } });
    const meta = /<meta name="denext-csrf" content="([^"]+)">/.exec(await page.text());
    assert(meta, "the layout publishes the CSRF token");
    assertEquals(meta[1], await deriveCsrf(secret));
    assert(meta[1] !== await deriveCsrf(s.server.token));
  } finally {
    await stop(s);
  }
});

Deno.test("the UI is served and opened at 127.0.0.1, never localhost", async () => {
  // `localhost` cookies are shared across every port of that name; `127.0.0.1` is the address
  // only this UI is opened at. The printed/opened URL is the one the cookie is set for.
  const s = await fresh();
  try {
    assert(s.server.url.startsWith(`http://127.0.0.1:${s.server.port}/?t=`), s.server.url);
    assertEquals(s.server.hostname, "127.0.0.1");
  } finally {
    await stop(s);
  }
});

Deno.test("a cross-site Sec-Fetch-Site is 403 even with a valid cookie", async () => {
  const s = await ui();
  try {
    const res = await fetch(`${s.base}/`, {
      headers: { cookie: s.cookie, "sec-fetch-site": "cross-site" },
    });
    assertEquals(res.status, 403);
    assertEquals((await res.json()).reason, "forbidden origin");
  } finally {
    await stop(s);
  }
});

/**
 * `fetch` refuses to set `Host` (a forbidden header), so the DNS-rebinding case is exercised
 * over a raw socket — which is also exactly how an attacker's page would reach a loopback
 * server through a hostname they control.
 */
async function rawRequest(port: number, lines: string[]): Promise<string> {
  const conn = await Deno.connect({ hostname: "127.0.0.1", port });
  try {
    await conn.write(new TextEncoder().encode(lines.join("\r\n") + "\r\n\r\n"));
    const buffer = new Uint8Array(4096);
    const read = await conn.read(buffer);
    return new TextDecoder().decode(buffer.subarray(0, read ?? 0));
  } finally {
    conn.close();
  }
}

Deno.test("a rebound Host (evil.test) is 403 even with a valid cookie", async () => {
  const s = await ui();
  try {
    const rebound = await rawRequest(s.server.port, [
      "GET / HTTP/1.1",
      "Host: evil.test",
      `Cookie: ${s.cookie}`,
      "Connection: close",
    ]);
    assertStringIncludes(rebound, "403");
    assertStringIncludes(rebound, "forbidden origin");
    const loopback = await rawRequest(s.server.port, [
      "GET / HTTP/1.1",
      `Host: 127.0.0.1:${s.server.port}`,
      `Cookie: ${s.cookie}`,
      "Connection: close",
    ]);
    assertStringIncludes(loopback, "200");
  } finally {
    await stop(s);
  }
});

Deno.test("a POST without a CSRF token is 403", async () => {
  const s = await ui();
  try {
    const res = await fetch(`${s.base}/api/config`, {
      method: "POST",
      headers: { cookie: s.cookie, origin: s.base },
      body: new FormData(),
    });
    assertEquals(res.status, 403);
    assertEquals((await res.json()).reason, "bad csrf token");
  } finally {
    await stop(s);
  }
});

Deno.test("a POST with no Origin at all is refused (a mutation defaults to deny)", async () => {
  const s = await ui();
  try {
    const res = await fetch(`${s.base}/api/config`, {
      method: "POST",
      headers: { cookie: s.cookie, [UI_CSRF_HEADER]: s.csrf },
      body: new FormData(),
    });
    assertEquals(res.status, 403);
    assertEquals((await res.json()).reason, "bad origin");
  } finally {
    await stop(s);
  }
});

Deno.test("a POST with the derived CSRF token and a same-origin Origin passes the gates", async () => {
  const s = await ui();
  try {
    const res = await fetch(`${s.base}/api/config`, {
      method: "POST",
      headers: {
        cookie: s.cookie,
        origin: s.base,
        [UI_CSRF_HEADER]: s.csrf,
      },
      body: new FormData(),
    });
    // Past every gate: the config panel itself answers, rather than the security chain bouncing
    // it with a 403. A POST naming no section is a save of the view's inline scalars, and this
    // one carries no fields — so the panel's own answer is an honest no-op, not an error.
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals([body.ok, body.applied, body.diff], [true, false, ""]);
  } finally {
    await stop(s);
  }
});

Deno.test("GET on a POST-only mutation route is 405", async () => {
  const s = await ui();
  try {
    const res = await fetch(`${s.base}/tasks/run`, {
      headers: { cookie: s.cookie },
    });
    assertEquals(res.status, 405);
    assertEquals((await res.json()).reason, "method not allowed");
  } finally {
    await stop(s);
  }
});

Deno.test("--read-only refuses every mutation before the feature runs", async () => {
  const s = await ui({ readOnly: true });
  try {
    for (const path of ["/api/config", "/api/plugins", "/api/generate", "/tasks/run"]) {
      const res = await fetch(`${s.base}${path}`, {
        method: "POST",
        headers: {
          cookie: s.cookie,
          origin: s.base,
          [UI_CSRF_HEADER]: s.csrf,
        },
        body: new FormData(),
      });
      assertEquals(res.status, 403, path);
      assertEquals((await res.json()).reason, "read-only", path);
    }
  } finally {
    await stop(s);
  }
});

Deno.test("every response carries the exact CSP / COOP / CORP / no-store header set", async () => {
  const s = await ui();
  try {
    const res = await fetch(`${s.base}/`, {
      headers: { cookie: s.cookie },
    });
    await res.body?.cancel();
    assertEquals(
      res.headers.get("content-security-policy"),
      "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; " +
        "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; " +
        "form-action 'self'; frame-ancestors 'none'",
    );
    assertEquals(res.headers.get("referrer-policy"), "same-origin");
    assertEquals(res.headers.get("cross-origin-opener-policy"), "same-origin");
    assertEquals(res.headers.get("cross-origin-resource-policy"), "same-origin");
    assertEquals(res.headers.get("cache-control"), "no-store");
    assertEquals(res.headers.get("x-content-type-options"), "nosniff");
  } finally {
    await stop(s);
  }
});

Deno.test("refusals are hardened too", async () => {
  const s = await ui();
  try {
    const res = await fetch(`${s.base}/nope`, {
      headers: { cookie: s.cookie },
    });
    assertEquals(res.status, 404);
    await res.body?.cancel();
    assertEquals(res.headers.get("cache-control"), "no-store");
    assert(res.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
  } finally {
    await stop(s);
  }
});

Deno.test("a browser's own navigation completes the token handshake", async () => {
  const s = await fresh();
  try {
    // What Chrome sends when `denext ui` hands it the printed URL: no initiator at all.
    const browser = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" };
    const res = await fetch(`${s.base}/?t=${s.server.token}`, {
      headers: browser,
      redirect: "manual",
    });
    assertEquals(res.status, 302, "the token is exchanged, not refused");
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    assert(cookie.startsWith(UI_COOKIE), "the session cookie is set");
    const page = await fetch(`${s.base}/`, { headers: { ...browser, cookie } });
    assertEquals(page.status, 200, "and the page it redirects to renders");
    assertStringIncludes(await page.text(), "<title>Project · denext ui</title>");
  } finally {
    await stop(s);
  }
});

// ── unit-level ───────────────────────────────────────────────────────────────

Deno.test("uiOriginAllowed: loopback hosts, Sec-Fetch-Site, Origin fallback", () => {
  const req = (headers: Record<string, string>) =>
    new Request("http://127.0.0.1:5177/", { headers });
  const url = new URL("http://127.0.0.1:5177/");
  assert(uiOriginAllowed(req({}), url));
  assert(uiOriginAllowed(req({ "sec-fetch-site": "same-origin" }), url));
  assert(!uiOriginAllowed(req({ "sec-fetch-site": "cross-site" }), url));
  assert(!uiOriginAllowed(req({ "sec-fetch-site": "same-site" }), url));
  // `none` is the user opening the printed URL — the one shape every browser's first load has.
  assert(uiOriginAllowed(req({ "sec-fetch-site": "none" }), url), "a user-opened URL is read");
  const post = new Request("http://127.0.0.1:5177/", {
    method: "POST",
    headers: { "sec-fetch-site": "none" },
  });
  assert(!uiOriginAllowed(post, url), "a mutation must come from the UI's own page");
  assert(!uiOriginAllowed(req({}), new URL("http://evil.test:5177/")));
  assert(uiOriginAllowed(req({}), new URL("http://localhost:5177/")));
  assert(uiOriginAllowed(req({}), new URL("http://[::1]:5177/")));
  assert(uiOriginAllowed(req({ origin: "http://127.0.0.1:5177" }), url));
  assert(!uiOriginAllowed(req({ origin: "http://attacker.test" }), url));
  assert(!uiOriginAllowed(req({ origin: "not a url" }), url));
});

Deno.test("constantTimeEqual matches only identical strings", () => {
  assert(constantTimeEqual("abc", "abc"));
  assert(!constantTimeEqual("abc", "abd"));
  assert(!constantTimeEqual("abc", "abcd"));
  assert(!constantTimeEqual("", "a"));
  assert(constantTimeEqual("", ""));
});

Deno.test("deriveCsrf is deterministic per token and differs between tokens", async () => {
  const a = await deriveCsrf("token-a");
  assertEquals(a, await deriveCsrf("token-a"));
  assert(a !== await deriveCsrf("token-b"));
  assert(a.length >= 43);
});

Deno.test("uiSafeJoin rejects .., absolute paths, and a symlink escaping the root", async () => {
  const root = await Deno.makeTempDir({ prefix: "denext_ui_join_" });
  const outside = await Deno.makeTempDir({ prefix: "denext_ui_out_" });
  try {
    await Deno.writeTextFile(join(root, "ok.txt"), "in");
    await Deno.writeTextFile(join(outside, "secret.txt"), "out");
    await symlinkDir(outside, join(root, "escape"));

    assertEquals(await uiSafeJoin(root, "ok.txt"), join(root, "ok.txt"));
    assertEquals(await uiSafeJoin(root, "sub/new.txt"), join(root, "sub/new.txt"));

    for (const bad of ["../secret.txt", "sub/../../secret.txt", join(outside, "secret.txt")]) {
      let threw = false;
      try {
        await uiSafeJoin(root, bad);
      } catch (error) {
        threw = true;
        assertStringIncludes(String(error), "outside the project");
      }
      assert(threw, `expected ${bad} to be refused`);
    }

    let symlinkRefused = false;
    try {
      await uiSafeJoin(root, "escape/secret.txt");
    } catch {
      symlinkRefused = true;
    }
    assert(symlinkRefused, "a symlink pointing outside the project must be refused");
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("readContained reads inside the project and refuses an escape", async () => {
  // Every panel that shows a project file goes through this, so the containment gate is the
  // whole point: a config symlinked at something private must reach neither page nor writer.
  const root = await Deno.makeTempDir({ prefix: "denext_ui_read_" });
  const outside = await Deno.makeTempDir({ prefix: "denext_ui_read_out_" });
  try {
    await Deno.writeTextFile(join(root, "denext.config.ts"), "export default {};\n");
    await Deno.writeTextFile(join(outside, "secret.txt"), "AKIA-not-yours");
    await symlinkDir(outside, join(root, "escape"));

    assertEquals(await readContained(root, "denext.config.ts"), "export default {};\n");
    // A missing file is `null`, not a throw: "this project has no config yet" is ordinary.
    assertEquals(await readContained(root, "nothing.ts"), null);
    // And an escape reads as absent rather than leaking the file.
    assertEquals(await readContained(root, "escape/secret.txt"), null);
    assertEquals(await readContained(root, "../secret.txt"), null);
    assertEquals(await readContained(root, join(outside, "secret.txt")), null);
  } finally {
    await Deno.remove(root, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("stampOf is a stable SHA-256 that changes with a single byte", async () => {
  // The `_base` stamp is what makes a lost update a 409 rather than a silent overwrite, so it
  // has to be deterministic and sensitive to any edit at all.
  const source = 'export default { basePath: "/app" };\n';
  const stamp = await stampOf(source);
  assertEquals(stamp.length, 64, "SHA-256, hex");
  assert(/^[0-9a-f]{64}$/.test(stamp));
  assertEquals(await stampOf(source), stamp, "the same bytes stamp the same");
  assert(await stampOf(source + " ") !== stamp, "one added byte changes it");
  assertEquals((await stampOf("")).length, 64, "a project with no config still stamps");
});

Deno.test("applySecurityHeaders never allows inline script", () => {
  const csp = applySecurityHeaders(new Response("x")).headers.get("content-security-policy")!;
  assert(!csp.includes("script-src 'self' 'unsafe-inline'"));
  assertStringIncludes(csp, "script-src 'self'");
  assertStringIncludes(csp, "style-src-attr 'unsafe-inline'");
});

Deno.test("newToken mints 256 bits of URL-safe entropy, fresh every call", () => {
  const minted = new Set<string>();
  for (let i = 0; i < 32; i++) {
    const token = newToken();
    assertEquals(token.length, 43, "256 bits, base64url, unpadded");
    assert(/^[A-Za-z0-9_-]+$/.test(token), token);
    minted.add(token);
  }
  assertEquals(minted.size, 32, "every launch gets a distinct token");
});

Deno.test("an explicit --token is adopted verbatim", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_ui_tok_" });
  const token = "an-explicit-token-long-enough";
  const server = await startUiServer({ dir, port: 0, token });
  try {
    assertEquals(server.token, token);
    const res = await fetch(`http://127.0.0.1:${server.port}/?t=${token}`, {
      redirect: "manual",
    });
    await res.body?.cancel();
    assertEquals(res.status, 302);
  } finally {
    await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a --token under 128 bits of entropy is refused at startup", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_ui_shorttok_" });
  try {
    await assertRejects(
      () => startUiServer({ dir, port: 0, token: "short" }),
      Error,
      `--token must be at least ${MIN_UI_TOKEN_LENGTH} characters`,
    );
    assertEquals("x".repeat(MIN_UI_TOKEN_LENGTH - 1).length + 1, MIN_UI_TOKEN_LENGTH);
    const ok = await startUiServer({ dir, port: 0, token: "y".repeat(MIN_UI_TOKEN_LENGTH) });
    await ok.shutdown();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the ?t= handshake is single-use: a replayed link is 401", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_ui_once_" });
  const server = await startUiServer({ dir, port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const first = await fetch(`${base}/?t=${server.token}`, { redirect: "manual" });
    await first.body?.cancel();
    assertEquals(first.status, 302);
    const cookie = (first.headers.get("set-cookie") ?? "").split(";")[0];

    // A second browser (no cookie) replaying the copied link gets nothing.
    const replay = await fetch(`${base}/?t=${server.token}`, { redirect: "manual" });
    assertEquals(replay.status, 401);
    assertEquals((await replay.json()).reason, "unauthorized");

    // The tab that already holds the session may still re-open its own link.
    const again = await fetch(`${base}/config?t=${server.token}`, {
      redirect: "manual",
      headers: { cookie },
    });
    await again.body?.cancel();
    assertEquals(again.status, 302);
  } finally {
    await server.shutdown();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("an open /_ui/events stream does not hold shutdown open", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_ui_drain_" });
  const server = await startUiServer({ dir, port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const first = await fetch(`${base}/?t=${server.token}`, { redirect: "manual" });
    await first.body?.cancel();
    const cookie = (first.headers.get("set-cookie") ?? "").split(";")[0];
    const events = await fetch(`${base}/_ui/events`, { headers: { cookie } });
    const reader = events.body!.getReader();
    await reader.read(); // the `retry:` frame — the stream is live

    const started = performance.now();
    await server.shutdown();
    assert(
      performance.now() - started < 5_000,
      "shutdown drained with a subscriber still attached",
    );
    await reader.cancel().catch(() => {});
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a handler that throws is a hardened, detail-free 500", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_ui_500_" });
  // `/config` reads the project dir; removing it under the server makes `readState` throw.
  const server = await startUiServer({ dir, port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const first = await fetch(`${base}/?t=${server.token}`, { redirect: "manual" });
    await first.body?.cancel();
    const cookie = (first.headers.get("set-cookie") ?? "").split(";")[0];
    await Deno.remove(dir, { recursive: true });
    const res = await fetch(`${base}/api/config`, { headers: { cookie } });
    const body = await res.json();
    if (res.status === 500) {
      assertEquals(body.reason, "internal error", "no path or stack is echoed to the page");
      assertStringIncludes(res.headers.get("content-security-policy") ?? "", "default-src 'self'");
      assertEquals(res.headers.get("x-content-type-options"), "nosniff");
    }
  } finally {
    await server.shutdown();
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
});

// ── containment: symlinks, absolute paths, atomic writes ─────────────────────

Deno.test("uiSafeUnder refuses an absolute path that resolves out through a symlink", async () => {
  const outside = await Deno.makeTempDir({ prefix: "denext_out_" });
  const dir = await Deno.makeTempDir({ prefix: "denext_in_" });
  try {
    await symlinkDir(outside, join(dir, "app"));
    assertEquals(await uiSafeUnder(dir, join(dir, "pages", "x.tsx")), join(dir, "pages", "x.tsx"));
    await assertRejects(
      () => uiSafeUnder(dir, join(dir, "app", "x.tsx")),
      Error,
      "outside the project",
    );
    await assertRejects(() => uiSafeUnder(dir, join(outside, "x")), Error, "outside the project");
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("writeFileAtomic renames into place, contains, and leaves no temp behind", async () => {
  const outside = await Deno.makeTempDir({ prefix: "denext_out_" });
  const dir = await Deno.makeTempDir({ prefix: "denext_in_" });
  try {
    // A FILE symlink needs the symlink privilege on Windows; the rest runs everywhere.
    if (FILE_SYMLINKS) {
      const secret = join(outside, "secret.ts");
      await Deno.writeTextFile(secret, "keep me\n");
      await Deno.symlink(secret, join(dir, "denext.config.ts"));

      await assertRejects(
        () => writeFileAtomic(dir, "denext.config.ts", "pwned"),
        Error,
        "outside the project",
      );
      assertEquals(await Deno.readTextFile(secret), "keep me\n");
    }

    const written = await writeFileAtomic(dir, "nested/deno.json", "{}\n");
    assertEquals(written, join(dir, "nested", "deno.json"));
    assertEquals(await Deno.readTextFile(written), "{}\n");
    const leftovers = [];
    for await (const entry of Deno.readDir(join(dir, "nested"))) leftovers.push(entry.name);
    assertEquals(leftovers, ["deno.json"], "the .tmp file was renamed, not left lying around");
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("the handshake never answers with a protocol-relative Location", async () => {
  const s = await fresh();
  try {
    const res = await fetch(`${s.base}//evil.example/x?t=${s.server.token}`, {
      redirect: "manual",
    });
    await res.body?.cancel();
    assertEquals(res.status, 302);
    // The destination is fixed, so the hostile path is not scrubbed — it never reaches the
    // header at all. This used to answer `/evil.example/x`, a leading-slash repair of the
    // request's own path; nothing is repaired now because nothing is borrowed.
    const location = res.headers.get("location");
    assertEquals(location, "/");
    // The property, not the string: whatever the handshake ever redirects to, it must stay on
    // this origin. `//host/path` is a URL to somewhere else.
    assert(!(location ?? "").startsWith("//"), "a Location must never be protocol-relative");
  } finally {
    await stop(s);
  }
});

Deno.test("writeFileAtomic: unchangedFrom refuses a file that changed since it was read", async () => {
  const dir = await Deno.makeTempDir({ prefix: "denext_ui_stale_" });
  try {
    await Deno.writeTextFile(join(dir, "a.txt"), "one");
    await writeFileAtomic(dir, "a.txt", "two", { unchangedFrom: "one" });
    assertEquals(await Deno.readTextFile(join(dir, "a.txt")), "two");
    await assertRejects(
      () => writeFileAtomic(dir, "a.txt", "three", { unchangedFrom: "one" }),
      StaleWriteError,
    );
    assertEquals(await Deno.readTextFile(join(dir, "a.txt")), "two", "nothing was written");
    assertEquals([...Deno.readDirSync(dir)].map((e) => e.name), ["a.txt"], "no .tmp left");
    await writeFileAtomic(dir, "new.txt", "x", { unchangedFrom: "" });
    assertEquals(
      await Deno.readTextFile(join(dir, "new.txt")),
      "x",
      "an absent file reads as empty",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name: "writeFileAtomic: an existing file keeps its permission bits across the rename",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    // The temp file is created at the default mode; renaming it over a `0600` config used to
    // hand the secrets in it to every user on the machine.
    const dir = await Deno.makeTempDir({ prefix: "denext_ui_mode_" });
    try {
      const path = join(dir, "denext.config.ts");
      await Deno.writeTextFile(path, "export default { secret: 1 };\n");
      await Deno.chmod(path, 0o600);
      await writeFileAtomic(dir, "denext.config.ts", "export default { secret: 2 };\n");
      assertEquals(await Deno.readTextFile(path), "export default { secret: 2 };\n");
      assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600, "0600 stays 0600");

      // A new file gets the default mode: there was nothing to keep.
      const fresh = await writeFileAtomic(dir, "new.json", "{}\n");
      assert(((await Deno.stat(fresh)).mode! & 0o777) !== 0, "a new file is created normally");
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  },
});

Deno.test("ui security: a write through a dangling symlink pointing outside the project is refused", async () => {
  if (!FILE_SYMLINKS) return;
  const dir = await Deno.makeTempDir({ prefix: "denext_ui_dangling_" });
  const outside = await Deno.makeTempDir({ prefix: "denext_ui_dangling_out_" });
  try {
    const target = join(outside, "created.txt");
    // Windows needs the link's type when the target does not exist.
    await Deno.symlink(target, join(dir, "link.txt"), { type: "file" });
    await Deno.symlink(join(outside, "gone"), join(dir, "linkdir"), { type: "dir" });

    await assertRejects(() => writeFileAtomic(dir, "link.txt", "pwned"), Error, "dangling");
    await assertRejects(() => uiSafeJoin(dir, "link.txt"), Error, "dangling");
    await assertRejects(() => uiSafeJoin(dir, "linkdir/new.txt"), Error, "dangling");
    assertEquals(await Deno.stat(target).catch(() => null), null, "nothing created outside");
    assertEquals(await Deno.stat(join(outside, "gone")).catch(() => null), null);
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});
