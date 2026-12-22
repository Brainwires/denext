import { Callout, Code, DocsShell } from "../../../components/ui.tsx";

export const metadata = {
  title: "Testing",
  description:
    "Two levels, both in-process and browser-free: whole-app testing via a fetch client, and component testing that mounts with real hooks and events.",
};

export default function Testing() {
  return (
    <DocsShell
      active="testing"
      title="Testing"
      lead="Two levels, both in-process and browser-free: whole-app testing via a fetch client, and component testing that mounts with real hooks and events."
    >
      <h2>App testing (the JS-disabled path)</h2>
      <p>
        <code>createTestApp</code>{" "}
        builds an in-process handler — no build, no socket — that renders Server Components, runs
        Server Actions and <code>middleware.ts</code>, and reads cookies.{" "}
        <code>createTestClient</code>{" "}
        wraps it with a cookie jar and form parse-and-submit, so you drive the app exactly as a
        JavaScript-disabled browser would.
      </p>
      <Code lang="ts">
        {`import { createTestApp, createTestClient } from "denext/testing";

const client = createTestClient(await createTestApp("./"));

// Log in through the rendered form — no client JS.
const page = await client.get("/login");
const res = await client.submit(client.form(page.text), { email, password });
// res.status === 303; the session cookie is now in client.cookies.
const home = await client.get("/");`}
      </Code>
      <Callout kind="note">
        This is how the <code>examples/notes</code>{" "}
        app asserts progressive enhancement in CI: every flow runs with no hydration. If a flow
        needed JavaScript, the test would fail.
      </Callout>
      <p>
        <code>client.cookies</code>{" "}
        keys cookies by name and sends every one on every request. For a browser's rules (host,{" "}
        <code>Path</code>, expiry, <code>Secure</code>, the <code>__Host-</code> /{" "}
        <code>__Secure-</code> prefixes, a <code>Domain</code>{" "}
        no wider than the registrable domain), pass the runtime's jar: on denext's Deno with{" "}
        <code>--unstable-cookies</code>,{" "}
        <code>createTestClient(app, {"{"} cookieJar: new Deno.CookieJar() {"}"})</code> (or{" "}
        <code>runtimeCookieJar()</code> from{" "}
        <code>denext/server</code>, null without the flag). Any object with{" "}
        <code>getCookieString</code>, <code>setCookie</code>, <code>getCookies</code> and{" "}
        <code>clear</code> works too.
      </p>
      <p>
        A request a test hands the handler in-process has no socket, so <code>clientIp()</code>{" "}
        answers <code>undefined</code>. Give the client the peer address the server would see:{" "}
        <code>createTestClient(app, {"{"} remoteAddr: "203.0.113.7" {"}"})</code>{" "}
        (an IPv4 or IPv6 address) puts it on every request, and a request's own{" "}
        <code>remoteAddr</code> overrides it, so per-address code (<code>clientIp()</code>,{" "}
        <code>clientIpForLimits()</code>,{" "}
        <code>rateLimit()</code>, auth's per-address budgets) is testable.
      </p>
      <Code lang="ts">
        {`const client = createTestClient(app, { remoteAddr: "203.0.113.7" });
await client.get("/api/ip"); // clientIp() === "203.0.113.7"
await client.get("/api/ip", { remoteAddr: "2001:db8::1" }); // this request alone`}
      </Code>
      <p>
        <code>createTestApp</code> resolves the app&apos;s proxy and origin settings as{" "}
        <code>denext start</code> does: <code>trustForwardedHeaders</code>,{" "}
        <code>canonicalOrigin</code>, <code>rateLimitHeader</code>,{" "}
        <code>rateLimitTrustedProxies</code> and <code>rateLimitLocalAddresses</code> (from{" "}
        <code>denext.config.ts</code>, or their <code>DENEXT_*</code>{" "}
        variables). So a test that sends <code>x-forwarded-for</code>{" "}
        from a trusted peer sees the address <code>clientIp()</code>{" "}
        would report in production, per-address limits key on the same address, and the same-origin
        checks see the app&apos;s configured origin.
      </p>
      <p>
        The <code>plugins</code> in <code>denext.config.ts</code> run as they do under{" "}
        <code>denext dev</code>: their prepare steps once, their route synthesizers over the scanned
        routes, and their request handlers for what the App Router doesn't match. A Pages Router app
        (<code>@denext/pages-router</code>), or a route a plugin serves, answers in the test the way
        it does in the server. Each <code>createTestApp</code> call gets its own plugin set. Its
        {" "}
        <code>close()</code>{" "}
        runs the plugins' teardowns and cancels the response bodies the test never read (as a server
        does when the client goes away), and <code>await using</code> calls it for you.
      </p>
      <Code lang="ts">
        {`await using app = await createTestApp("./"); // pages/ + plugins: [pagesRouter()]
const client = createTestClient(app);
assertEquals((await client.get("/api/hello")).status, 200); // a Pages API route`}
      </Code>
      <p>
        The rest of what <code>denext start</code>{" "}
        runs comes up too. The plugins' build steps run, and the files they emit (<code>
          emitFile
        </code>) are served; they write into a temporary directory, never your{" "}
        <code>.denext/</code>. Every <code>jobs/</code> module is registered, so{" "}
        <code>runJob(name)</code>{" "}
        works from the test and from a route it requests (no schedule fires). The{" "}
        <code>services/</code> tree starts under its supervisor, and <code>close()</code>{" "}
        stops it. Pass <code>{`{ buildSteps: false }`}</code>, <code>{`{ jobs: false }`}</code> or
        {" "}
        <code>{`{ services: false }`}</code>{" "}
        to leave one out. Services are supervised process-wide, so close one test app before you
        start another.
      </p>
      <Code lang="ts">
        {`import { runJob } from "denext/server";

await using app = await createTestApp("./"); // jobs/digest.ts, services/queue.ts
assertEquals(await runJob("digest", { day: "mon" }), "sent");
const feed = await createTestClient(app).get("/feed.xml"); // emitted by a plugin build step`}
      </Code>

      <h2>Component testing</h2>
      <p>
        <code>render</code>{" "}
        mounts a single component into an in-memory DOM with real hooks, effects, and events, and
        returns Testing-Library-style queries plus{" "}
        <code>fireEvent</code>. For higher-fidelity interactions, <code>userEvent</code>{" "}
        dispatches the full DOM-event sequence a real click or keystroke produces.
      </p>
      <Code lang="ts">
        {`import { render, userEvent } from "denext/testing";
import { h } from "denext/jsx-runtime";

const screen = await render(h(Counter, null));
await userEvent.click(screen.getByRole("button"));
assertEquals(screen.getByRole("button").textContent, "Count: 1");`}
      </Code>
      <p>
        <code>render</code>, <code>fireEvent</code>, <code>rerender</code>, and <code>unmount</code>
        {" "}
        are async — <code>await</code>{" "}
        them so effects and state updates settle before you assert. Sync queries include{" "}
        <code>getByRole</code> (over a broad implicit-ARIA role table), <code>getByText</code>,{" "}
        <code>getByLabelText</code>, <code>getByPlaceholderText</code>,{" "}
        <code>getByTestId</code>, and their <code>query*</code>/<code>getAll*</code> variants.
      </p>
      <p>
        SVG and MathML render as in a browser: <code>&lt;svg&gt;</code>{" "}
        and its content are created in the SVG namespace (a{" "}
        <code>&lt;foreignObject&gt;</code>&apos;s children are HTML again), with case-kept tag names
        such as <code>linearGradient</code>, so a queried element reports <code>namespaceURI</code>,
        {" "}
        <code>localName</code> and <code>getAttributeNS</code>{" "}
        and events fire on SVG elements like any other.
      </p>
      <p>
        Form fields behave as in a browser too. A <code>&lt;select&gt;</code>, controlled (
        <code>value</code>) or not (<code>defaultValue</code>, <code>multiple</code>,{" "}
        <code>&lt;optgroup&gt;</code>s), has <code>options</code>, <code>selectedOptions</code>,
        {" "}
        <code>selectedIndex</code> and a <code>value</code> that follows its selected option; an
        {" "}
        <code>&lt;option&gt;</code> has <code>selected</code> and a <code>value</code>{" "}
        that falls back to its text. So{" "}
        <code>fireEvent.change(select, {'{ target: { value: "b" } }'})</code> or{" "}
        <code>userEvent.selectOptions(select, "b")</code> selects that option.
      </p>
      <p>
        A click on a submit button submits its form: a <code>&lt;button&gt;</code> with no{" "}
        <code>type</code> or <code>type="submit"</code>, or an{" "}
        <code>&lt;input type="submit"&gt;</code>, fires <code>submit</code> at its form (the one its
        {" "}
        <code>form</code> attribute names, else the nearest) with the button as{" "}
        <code>submitter</code>, unless the click was prevented or the button is disabled. So{" "}
        <code>await userEvent.click(screen.getByRole("button", {'{ name: "Save" }'}))</code>{" "}
        runs the form's <code>onSubmit</code> or action as a real click does.
      </p>
      <p>
        Elements also have <code>className</code>, <code>querySelector</code> and{" "}
        <code>querySelectorAll</code> (type, <code>#id</code>, <code>.class</code>{" "}
        and attribute selectors, the four combinators, selector lists, <code>:not()</code>,{" "}
        <code>:first-child</code>, <code>:last-child</code>, <code>:only-child</code>,{" "}
        <code>:empty</code>, <code>:checked</code>, <code>:disabled</code> and{" "}
        <code>:enabled</code>; anything else throws a <code>SyntaxError</code>, and{" "}
        <code>querySelectorAll</code> returns an array), and <code>focus()</code> /{" "}
        <code>blur()</code>. Focusing a form control, a link or an element with{" "}
        <code>tabindex</code> blurs the previous one (<code>blur</code>,{" "}
        <code>focusout</code>), fires <code>focus</code> and <code>focusin</code>, and makes it{" "}
        <code>el.ownerDocument.activeElement</code> (<code>null</code>{" "}
        when nothing has focus, where a browser answers <code>&lt;body&gt;</code>);{" "}
        <code>userEvent.click</code> focuses a focusable element the same way.
      </p>
      <Code lang="ts">
        {`const screen = await render(h(SignIn, null));
await userEvent.click(screen.getByLabelText("Email"));
assertEquals(screen.container.ownerDocument?.activeElement, screen.getByLabelText("Email"));
assertEquals(screen.container.querySelector("form > button.primary")?.className, "primary");`}
      </Code>
      <p>
        For state that settles <em>after</em> an async effect, use the async <code>findBy*</code>
        {" "}
        queries (or <code>waitFor</code>){" "}
        — they retry, flushing pending work between attempts, until the match appears or a timeout
        elapses.
      </p>
      <Code lang="ts">
        {`import { render, userEvent, waitFor } from "denext/testing";

const screen = await render(h(Profile, null));
await userEvent.type(screen.getByLabelText("Search"), "ada");

// findBy* resolves once the async result lands.
const row = await screen.findByText("Ada Lovelace");
// …or wait on any assertion:
await waitFor(() => assertEquals(screen.getByRole("status").textContent, "1 result"));`}
      </Code>
      <p>
        <code>userEvent</code> covers <code>click</code>, <code>dblClick</code>, <code>type</code>,
        {" "}
        <code>clear</code>, <code>keyboard</code>, and <code>selectOptions</code>; call{" "}
        <code>userEvent.setup()</code> for Testing-Library compatibility.
      </p>
      <p>
        <code>render</code> does not turn on denext's development mode, so{" "}
        <code>captureOwnerStack()</code> (from the <code>react</code> alias) returns{" "}
        <code>null</code>{" "}
        in a component test, as React's does in production. Don't assert on its text there.
      </p>

      <h2 id="route-handlers">Route handlers and defineApi</h2>
      <p>
        The same in-process handler serves <code>route.ts</code>{" "}
        modules, so an API is tested through the client too. <code>post</code> takes{" "}
        <code>{"{ json }"}</code> (sets <code>content-type: application/json</code>) or{" "}
        <code>{"{ form }"}</code>; a response's body is already read into <code>text</code>, and
        {" "}
        <code>json()</code> parses it. A <code>defineApi</code>{" "}
        route answers a schema mismatch with the structured <code>400</code>{" "}
        envelope and a declared error code with its status — assert on those rather than on prose.
      </p>
      <Code lang="ts">
        {`import { assertEquals } from "@std/assert";
import { createTestApp, createTestClient } from "denext/testing";

const client = createTestClient(await createTestApp("./"));

const ok = await client.post("/api/notes", { json: { title: "hello" } });
assertEquals(ok.status, 200);
assertEquals(ok.json(), { id: 1, title: "hello" });

const bad = await client.post("/api/notes", { json: { title: "" } });
assertEquals(bad.status, 400);
assertEquals((bad.json() as { error: { code: string } }).error.code, "validation");
// bad.json().error.fieldErrors.title carries the schema's message

const long = await client.post("/api/notes", { json: { title: "x".repeat(30) } });
assertEquals(long.status, 422); // errors: { too_long: 422 } in the route

const wrongMethod = await client.get("/api/notes");
assertEquals(wrongMethod.status, 405);
assertEquals(wrongMethod.headers.get("allow"), "POST");`}
      </Code>
      <p>
        The client sets <code>Host</code> and, on unsafe methods, a same-origin{" "}
        <code>Origin</code>, so a Server Action or the batch endpoint passes its CSRF check without
        ceremony; pass <code>{'{ headers: { origin: "https://evil.example" } }'}</code>{" "}
        to test the rejection.
      </p>

      <h2 id="server-actions">Calling a Server Action directly</h2>
      <p>
        A <code>"use server"</code> function is an ordinary async function: import it and call it. A
        {" "}
        <code>defineAction</code> action has the <code>useActionState</code> shape —{" "}
        <code>(prevState, formData)</code> — so pass <code>idleActionState()</code>{" "}
        as the first argument and a <code>FormData</code>{" "}
        as the second, and assert on the typed result.
      </p>
      <Code lang="ts">
        {`import { assertEquals } from "@std/assert";
import { idleActionState } from "denext";
import { createNote } from "../app/actions.ts";

const fd = new FormData();
fd.set("title", "  direct  ");
assertEquals(await createNote(idleActionState(), fd), { ok: true, data: { id: 7, title: "direct" } });

const bad = await createNote(idleActionState(), new FormData());
assertEquals(bad, { ok: false, error: "bad", fieldErrors: { title: "Title is required" } });`}
      </Code>
      <p>
        That exercises the handler without a request context, so <code>cookies()</code> /{" "}
        <code>headers()</code>{" "}
        inside it are unavailable; drive an action that reads them through the client instead
        (render the form, <code>submit</code> it), which is also the progressive-enhancement proof.
      </p>

      <h2 id="jobs">Running a job</h2>
      <p>
        <code>createTestApp</code> does not scan{" "}
        <code>jobs/</code>; register the module you want and run it. <code>runJob</code>{" "}
        returns the handler's value.
      </p>
      <Code lang="ts">
        {`import { registerJob, runJob } from "denext/server";

registerJob("cleanup", (await import("../jobs/cleanup.ts")).default);
assertEquals(await runJob("cleanup", { dry: true }), "cleaned 0 rows (dry run)");`}
      </Code>

      <h2 id="environment">Environment and a throwaway database</h2>
      <p>
        Tests run under plain <code>deno test</code>, which loads no <code>.env</code>. Call{" "}
        <code>loadEnv</code> yourself with the <code>test</code> mode — it reads <code>.env</code>,
        {" "}
        <code>.env.test</code> and <code>.env.test.local</code> (never{" "}
        <code>.env.local</code>, as in Next) and sets what the shell has not already set. Or export
        {" "}
        <code>DENEXT_ENV=test</code> in the task and let <code>loadEnv()</code> pick the mode up.
      </p>
      <Code lang="ts">
        {`// tests/setup.ts — import it first from every test file
import { loadEnv } from "denext/server";
await loadEnv({ mode: "test" }); // .env.test: DB_PATH=:memory:`}
      </Code>
      <p>
        A database module that opens <code>Deno.env.get("DB_PATH")</code>{" "}
        once at module scope then gets a private in-memory database per test{" "}
        <em>process</em>. For a fresh file per test, make the path a parameter and use a temp dir:
      </p>
      <Code lang="ts">
        {`import { DatabaseSync } from "node:sqlite";

Deno.test("notes round-trip", async () => {
  const dir = await Deno.makeTempDir();
  const db = new DatabaseSync(\`\${dir}/test.db\`);
  try {
    db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
    db.prepare("INSERT INTO notes (title) VALUES (?)").run("hi");
    assertEquals(db.prepare("SELECT count(*) AS n FROM notes").get(), { n: 1 });
  } finally {
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});`}
      </Code>

      <h2 id="stubbing-fetch">Stubbing fetch</h2>
      <p>
        Server code calls the global{" "}
        <code>fetch</code>, so replacing it for the duration of a test is enough — do it{" "}
        <em>after</em> <code>createTestApp</code>{" "}
        (which installs the fetch-cache wrapper once, capturing the fetch it found) and restore it
        in <code>finally</code>. <code>stub</code> from <code>@std/testing/mock</code>{" "}
        does the same with call assertions.
      </p>
      <Code lang="ts">
        {`const handler = await createTestApp("./");
const real = globalThis.fetch;
globalThis.fetch = (input) =>
  Promise.resolve(
    String(input).endsWith("/products")
      ? Response.json([{ id: 1, title: "stubbed" }])
      : new Response("unexpected fetch: " + input, { status: 599 }),
  );
try {
  const page = await createTestClient(handler).get("/");
  assertStringIncludes(page.text, "stubbed");
} finally {
  globalThis.fetch = real;
}`}
      </Code>
      <p>
        A <code>fetch</code> stub does <em>not</em> reach{" "}
        <code>safeFetch</code>: it resolves the host and opens the socket to the pinned address
        itself, precisely so nothing can redirect it — and it refuses loopback, so a local test
        server is out too. Put the <code>safeFetch</code>{" "}
        call behind a small module of your own (<code>
          fetchPreview(url)
        </code>) and stub that module's export in the test.
      </p>

      <h2 id="mobile">Mobile code</h2>
      <p>
        Code that uses <code>denext/mobile</code>{" "}
        takes its web path in a test: a component that uses it renders without setup, and a fallback
        that needs a browser API Deno lacks (the clipboard, Web Share) needs a fake of that API. To
        test the path inside the iOS/Android shell, install a fake <code>Capacitor</code>{" "}
        global with the plugin methods your code calls, and remove it in <code>finally</code>
        : see <a href="/docs/mobile#testing-mobile-code">Testing mobile code</a>.
      </p>

      <h2 id="vitest">Vitest suites: fake timers and module mocks</h2>
      <p>
        <code>denext test</code> runs <code>deno test</code> on{" "}
        <a href="/docs/toolchain">denext&apos;s Deno toolchain</a>, which has Vitest&apos;s API
        built in. A test file that imports <code>vitest</code> gets what <code>Deno.test</code>{" "}
        alone can&apos;t give you: a fake clock and a fake <code>Date</code>{" "}
        (<code>vi.useFakeTimers()</code>, <code>vi.advanceTimersByTimeAsync()</code>,{" "}
        <code>vi.setSystemTime()</code>), module mocks (<code>vi.mock()</code>{" "}
        — replace a module that calls a payment API or shells out), fresh module instances (<code>
          vi.resetModules()
        </code>{" "}
        then <code>await import()</code>) and <code>vi.stubGlobal</code> / <code>vi.stubEnv</code>
        {" "}
        with automatic restore. <code>vitest</code>{" "}
        needs no import-map entry, and an existing Vitest or Jest suite runs as it is.
      </p>
      <Code lang="ts">
        {`// tests/reminder.vitest.ts
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/mailer.ts", () => ({ send: vi.fn(async () => {}) }));
const { send } = await import("../lib/mailer.ts");
const { scheduleReminder } = await import("../lib/reminder.ts");

describe("scheduleReminder", () => {
  afterEach(() => vi.useRealTimers());
  it("mails once the hour is up", async () => {
    vi.useFakeTimers();
    scheduleReminder("ada@example.com", 60 * 60_000);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(send).toHaveBeenCalledOnce();
  });
});`}
      </Code>
      <p>
        Upstream Deno cannot resolve <code>vitest</code>. If a plain <code>deno test</code>{" "}
        also runs in your project, give these files a name its discovery skips, such as{" "}
        <code>*.vitest.ts</code>: <code>denext test</code>{" "}
        with no path named runs them as a second pass after the <code>Deno.test</code>{" "}
        files (name one to run it alone:{" "}
        <code>denext test tests/reminder.vitest.ts</code>). The Vitest layer needs no permission of
        its own, so <code>denext deno test --allow-read …</code> lists only what the tests use.{" "}
        <code>denext test --coverage</code>{" "}
        writes both passes into one directory and makes one report from them (the summary,{" "}
        <code>coverage/lcov.info</code> and{" "}
        <code>coverage/html/</code>): the Vitest transform changes the code a module emits, and the
        toolchain&apos;s <code>deno coverage</code>{" "}
        maps each run back through its own source map, so a line either pass ran counts as covered.
      </p>

      <h2 id="probing-every-route">Probing every route</h2>
      <p>
        <code>probeApp</code>{" "}
        renders every route on the same in-process handler (dynamic ones through{" "}
        <code>generateStaticParams</code>) and asserts a well-formed document: a doctype, one{" "}
        <code>&lt;html&gt;</code> / <code>&lt;head&gt;</code> /{" "}
        <code>&lt;body&gt;</code>, a non-empty{" "}
        <code>&lt;title&gt;</code>, no crash. It also fails a route whose server error an{" "}
        <code>error.tsx</code> boundary caught and rendered at 200 (the <code>no-caught-error</code>
        {" "}
        check, with the error's message and digest), a streamed Suspense hole included; it reads the
        error in process, so nothing is added to the response. A streamed Suspense hole left on its
        fallback by an error nothing inside it caught fails the <code>no-stuck-hole</code> check.
        {" "}
        <code>denext doctor</code> runs the same probe.
      </p>
      <Code lang="ts">
        {`import { formatReport, probeApp } from "denext/testing";

Deno.test("every route renders a valid document", async () => {
  const report = await probeApp("./");
  if (!report.ok) throw new Error(formatReport(report));
});`}
      </Code>
      <p>
        See <a href="/docs/doctor-audit">Doctor &amp; audit</a>{" "}
        for the options and what the probe cannot see.
      </p>

      <h2 id="ci">Continuous integration</h2>
      <p>
        Nothing here needs a browser or a service, so CI is <code>deno test</code>. Define one{" "}
        <code>check</code> task and run it:
      </p>
      <Code lang="json">
        {`// deno.json
{
  "tasks": {
    "check": "deno fmt --check && deno lint && deno test -A"
  }
}`}
      </Code>
      <Code lang="yaml">
        {`# .github/workflows/ci.yml
name: ci
on: [push, pull_request]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: denoland/setup-deno@v2
        with:
          deno-version: v2.x
      - run: deno install          # from deno.lock
      - run: deno run -A jsr:@denext/denext@^5.0.0/cli task check   # on denext's Deno toolchain
      - run: deno run -A jsr:@denext/denext@^5.0.0/cli doctor   # renders every route, exits 1 on a bad document
      - run: deno run -A jsr:@denext/denext@^5.0.0/cli audit --strict`}
      </Code>
      <p>
        <code>denext doctor</code>{" "}
        is the conformance gate (every route rendered, a well-formed document asserted, no error an
        {" "}
        <code>error.tsx</code> caught) and <code>denext audit --strict</code>{" "}
        fails the build if runtime source imports npm, and also runs <code>deno audit</code>{" "}
        over the lockfile (<code>--skip-deno-audit</code> leaves that half out) — see{" "}
        <a href="/docs/doctor-audit">Doctor &amp; audit</a>. Add <code>--coverage</code>{" "}
        to the test step and <code>deno coverage</code> after it for a report. A plain{" "}
        <code>deno task</code> runs the <code>deno test</code>{" "}
        inside it on the Deno that started it; tests that use the toolchain&apos;s Vitest/Jest
        compatibility or <code>Deno.SQL</code> run with <code>denext task check</code> instead (see
        {" "}
        <a href="/docs/toolchain">the toolchain</a>).
      </p>

      <h2 id="browser-tests">Browser tests with astral</h2>
      <p>
        When a flow needs real JavaScript — hydration, a Live socket, a client-only widget — drive
        headless Chromium with <a href="https://jsr.io/@astral/astral">@astral/astral</a>{" "}
        (Deno's Puppeteer-shaped driver; it downloads a browser on first use) against{" "}
        <code>denext dev</code> on a fixed port. This is how denext's own e2e suite works (<code>
          tests/e2e/
        </code>).
      </p>
      <Code lang="ts">
        {`// tests/e2e/counter.test.ts — run with: deno test -A tests/e2e/
import { assertEquals } from "@std/assert";
import { launch } from "@astral/astral";

const PORT = 3123;
const ORIGIN = \`http://127.0.0.1:\${PORT}\`;

async function startDev(): Promise<() => Promise<void>> {
  const child = new Deno.Command("deno", {
    args: ["run", "-A", "jsr:@denext/denext@^4.0.0/cli", "dev", ".", "--port", String(PORT)],
    stdout: "null",
    stderr: "inherit",
  }).spawn();
  for (let i = 0; i < 100; i++) { // wait until it answers
    try {
      if ((await fetch(ORIGIN + "/")).ok) break;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return async () => {
    child.kill("SIGTERM");
    await child.status;
  };
}

Deno.test("the counter hydrates and increments", async () => {
  const stop = await startDev();
  const browser = await launch({ headless: true });
  try {
    const page = await browser.newPage(ORIGIN + "/");
    await page.waitForSelector("button", { timeout: 20_000 });
    const button = await page.$("button");
    await button!.click();
    const text = await page.evaluate(() => document.querySelector("button")?.textContent);
    assertEquals(text, "Clicked 1");
  } finally {
    await browser.close();
    await stop();
  }
});`}
      </Code>
      <p>
        Keep browser tests in their own directory and out of <code>deno task check</code> (add{" "}
        <code>--ignore=tests/e2e/</code>{" "}
        to the unit run) so the fast suite stays fast; run them on a schedule or before a release.
        Against a production build, replace <code>dev</code> with <code>build</code> then{" "}
        <code>start --port</code>. In CI, Chromium needs <code>--no-sandbox</code> on most runners:
        {" "}
        <code>launch({"{"} args: ["--no-sandbox"] {"}"})</code>.
      </p>
      <h2>Store contracts</h2>
      <p>
        A <code>CacheStore</code>, <code>SessionStore</code> or <code>RateLimitStore</code>{" "}
        of your own proves itself with the suites denext's in-memory, SQLite, Postgres, Redis and
        Deno KV stores pass: <code>cacheStoreContract</code>, <code>sessionStoreContract</code> and
        {" "}
        <code>rateLimitStoreContract</code> from{" "}
        <code>denext/testing</code>. Each case runs as a step on a fresh store from your factory;
        see{" "}
        <a href="/docs/multi-instance#your-own-store">
          Multi-instance › Your own store
        </a>.
      </p>
    </DocsShell>
  );
}
