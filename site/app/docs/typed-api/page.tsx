import { Callout, Code, DocsShell } from "../../../components/ui.tsx";

export const metadata = {
  title: "Typed API, end to end",
  description:
    "defineApi route handlers validated by Standard Schemas, a client typed from the routes themselves, batching and in-process SSR calls, typed live queries and server push — no tRPC, no codegen client, zero npm.",
};

export default function TypedApi() {
  return (
    <DocsShell
      active="typed-api"
      title="Typed API, end to end"
      lead="Declare a route handler's schemas once. Validation, the client's types, its error codes, the live query and the server push all derive from that — no tRPC, no hand-written client, no separate schema language."
    >
      <h2>The idea</h2>
      <p>
        A <code>route.ts</code> handler is a function over{" "}
        <code>Request → Response</code>; its body is whatever <code>req.json()</code>{" "}
        yields and a caller of your own API gets <code>any</code>{" "}
        back. denext closes both gaps in core: <code>defineApi</code>{" "}
        validates the request against Standard Schemas before your code runs, and the generated{" "}
        <code>.denext/api.ts</code> imports each route module's <em>type</em> so{" "}
        <code>createApiClient()</code> and <code>useApi</code>{" "}
        are checked against the routes themselves — path, method, params, query, body, response, and
        the error codes the route declares.
      </p>
      <Callout kind="note">
        Everything here is validator-agnostic: Zod, Valibot, ArkType, TypeBox, or a hand-rolled
        object with a <code>~standard</code>{" "}
        property all work, because denext speaks the Standard Schema interface, not a library.
      </Callout>

      <h2>A validated route handler</h2>
      <Code lang="ts">
        {`// app/api/posts/[id]/route.ts
import { createApi, defineApi, requireSession, rateLimit } from "denext/server";
import { z } from "zod";

export const GET = defineApi({
  params: z.object({ id: z.string() }),
  query: z.object({ expand: z.enum(["author", "none"]).optional() }),
  response: z.object({ id: z.string(), title: z.string() }), // strips undeclared keys — in prod too
  errors: { not_found: 404 },
}, async ({ params, query, fail }) => (await db.posts.get(params.id, query.expand)) ?? fail("not_found"));

const authed = createApi().use(rateLimit({ max: 60, windowMs: 60_000 })).use(requireSession());

export const PATCH = authed.define({
  params: z.object({ id: z.string() }),
  body: z.object({ title: z.string().min(1) }),
  errors: { not_owner: 403 },
}, async ({ params, body, ctx, fail }) => {
  if ((await db.posts.owner(params.id)) !== ctx.session.user.id) fail("not_owner");
  return db.posts.update(params.id, body);
});`}
      </Code>
      <p>
        The order per request is body cap → middleware → validate → handler → response check, so
        {" "}
        <code>requireSession</code> and <code>rateLimit</code>{" "}
        reject before any schema runs and an unauthenticated caller learns nothing about the
        endpoint's shape. A mismatch is a structured 400:
      </p>
      <Code lang="json">
        {`{ "error": { "code": "validation", "status": 400, "message": "Validation failed",
             "fieldErrors": { "title": "String must contain at least 1 character(s)" },
             "data": { "source": "body" } } }`}
      </Code>
      <p>
        <code>fail("not_owner")</code> throws the declared 403 as the same envelope;{" "}
        <code>throw new ApiError(409, "conflict", {"{ data }"})</code>{" "}
        works from any handler, plain ones included. An unknown throw in a <code>defineApi</code>
        {" "}
        route is a redacted JSON 500 (<code>internal</code> + a <code>digest</code>{" "}
        that correlates with the server log), exactly like a <code>defineAction</code> error.
      </p>

      <h3>Returning the failure — err()</h3>
      <p>
        A handler may also <em>return</em> <code>err(code, init?)</code> from{" "}
        <code>denext/result</code> instead of calling{" "}
        <code>fail()</code>. The response is the same envelope with the declared status, and{" "}
        <code>init</code> is the <code>{"{ message?, data?, fieldErrors?, headers? }"}</code> that
        {" "}
        <code>fail()</code> takes. The code is checked against the endpoint's <code>errors</code>
        {" "}
        (<code>err("typo")</code> is a compile error, with or without a <code>response</code>{" "}
        schema; the type of a valid return is <code>ApiErr&lt;typeof def&gt;</code> from{" "}
        <code>denext/server</code>), and the <code>Err</code>{" "}
        is dropped from the response type the typed client sees. Only a value <code>err()</code>
        {" "}
        made counts: a plain <code>{"{ ok: false }"}</code> object is still a 200 body. See{" "}
        <a href="/docs/errors-as-values">Errors as values</a>.
      </p>
      <Code lang="ts">
        {`import { err } from "denext/result";

export const GET = defineApi({
  params: z.object({ id: z.string() }),
  response: z.object({ id: z.string(), title: z.string() }),
  errors: { not_found: 404 },
}, async ({ params }) => (await db.posts.get(params.id)) ?? err("not_found"));`}
      </Code>

      <h3>After the handler — withResponseHook()</h3>
      <p>
        A middleware may also act on the way out. <code>withResponseHook(mw, onResponse)</code> from
        {" "}
        <code>denext/server</code> gives it an <code>onResponse(input, response)</code>{" "}
        hook that runs after the handler and returns a replacement <code>Response</code>{" "}
        (to sign it, add headers, rewrite it) or nothing to keep it. The hooks run innermost first,
        so the outermost middleware sees the final answer last; <code>input.ctx</code>{" "}
        is the typed context the chain accumulated, the middleware's own extension included. A hook
        sees the error envelope of an <code>ApiError</code> thrown past it too —{" "}
        <code>fail()</code>, a returned{" "}
        <code>err()</code>, a validation failure, an inner middleware's refusal — and a{" "}
        <code>Response</code>{" "}
        an inner middleware short-circuited with. Only middleware whose own "before" half completed
        runs its hook. An unknown throw (the redacted 500) and a control signal such as{" "}
        <code>redirect()</code> or <code>notFound()</code>{" "}
        skip the hooks, and a hook that throws ends the chain. Hooks document nothing: the{" "}
        <code>@denext/openapi</code> output is the same with or without them.
      </p>
      <Code lang="ts">
        {`import { createApi, withResponseHook } from "denext/server";

const signed = withResponseHook(() => undefined, async (_input, res) => {
  const headers = new Headers(res.headers);
  headers.set("x-signature", await sign(await res.clone().arrayBuffer()));
  return new Response(res.body, { status: res.status, headers });
});

export const GET = createApi().use(signed).define({}, () => ({ ok: true }));`}
      </Code>

      <h2>CORS and CSRF — cors() and csrf()</h2>
      <Code lang="ts">
        {`// app/api/cart/route.ts
import { cors, createApi, csrf, requireSession } from "denext/server";

const cart = createApi()
  .use(cors({ origins: ["https://shop.example.com"], credentials: true }))
  .use(csrf({ allowedOrigins: ["https://shop.example.com"] }))
  .use(requireSession());

export const POST = cart.define({ body: CartItem }, ({ body, ctx }) => addToCart(ctx.session, body));`}
      </Code>
      <p>
        <code>cors(policy)</code> takes the same policy as the app's <code>cors</code>{" "}
        config — exact origins, <code>methods</code>, <code>headers</code>,{" "}
        <code>exposeHeaders</code>, <code>credentials</code>, <code>maxAge</code>{" "}
        — validated when the module loads, scoped to the endpoint it guards. The framework answers
        the preflight for that method (a <code>204</code>, before <code>middleware.ts</code>{" "}
        and before the chain runs) and decorates every response the endpoint produces, errors
        included. It replaces the route's <code>export const cors</code>{" "}
        and the app's policy for that method.
      </p>
      <p>
        <code>csrf()</code>{" "}
        refuses cross-site writes on a cookie-authenticated endpoint with the rule Server Actions
        use: a non-<code>GET</code>/<code>HEAD</code>/<code>OPTIONS</code>{" "}
        request carrying a cookie must come from the app's own origin, its{" "}
        <code>allowedOrigins</code>{" "}
        (app config or the middleware's own), or its Deno Desktop origin — by{" "}
        <code>Origin</code>, else{" "}
        <code>Referer</code>, and neither is a refusal. A request with no cookie passes (there is no
        ambient credential to abuse; <code>checkCookieless: true</code> checks it too).{" "}
        <code>doubleSubmit: true</code> also requires an <code>x-csrf-token</code>{" "}
        header equal to the token cookie, which the middleware issues (readable by script,{" "}
        <code>SameSite=Strict</code>) to any request that lacks it: <code>__Host-denext-csrf</code>
        {" "}
        on a secure request (https, or a trusted proxy's{" "}
        <code>x-forwarded-proto</code>), so a sibling subdomain can't plant one, and{" "}
        <code>denext-csrf</code>{" "}
        over plain http. Either name is read, except that a secure request ignores the unprefixed
        one. A refusal is a 403 <code>csrf_failed</code>{" "}
        envelope, and the code joins the endpoint's documented errors in{" "}
        <code>@denext/openapi</code>. CORS only governs what a browser lets a page read, so a
        cookie-authenticated endpoint open to another origin wants both.
      </p>

      <h2>The typed client</h2>
      <Code lang="ts">
        {`import { createApiClient, isApiClientError } from "denext";
import type {} from "./.denext/api.ts"; // path relative to your file; type-only, ships nothing

const api = createApiClient(); // typed against THIS app's routes

const post = await api("/api/posts/[id]", "GET", { params: { id: "1" }, query: { expand: "author" } });
//    ^? { id: string; title: string }

try {
  await api("/api/posts/[id]", "PATCH", { params: { id: "1" }, body: { title: "" } });
} catch (err) {
  if (isApiClientError(err)) err.code; // "not_owner" | "validation" | "unauthorized" | … (declared ∪ builtin)
}`}
      </Code>
      <ul>
        <li>
          <strong>Dedupe.</strong>{" "}
          Concurrent equal GET/HEAD calls share one fetch. During SSR the in-flight table is the
          request's own — two users' renders can never share a promise.
        </li>
        <li>
          <strong>Batching.</strong> The calls a page makes in one tick ride one{" "}
          <code>POST /_denext/api-batch</code>. Same-origin only, a marker header a{" "}
          <code>{"<form>"}</code>{" "}
          cannot set, capped, and every item runs as a sub-request through the full pipeline, so
          middleware applies exactly as to a direct call. Each item keeps the parent&apos;s client
          address — including the <code>rateLimitHeader</code> header the app names — so a per-route
          {" "}
          <code>rateLimit()</code>{" "}
          counts a batched call like a direct one. Reads run concurrently; a mutation (POST, PUT,
          PATCH, DELETE) runs alone, after every call made before it has settled and before any made
          after it starts — the order you called them in. Each mutation passes its own route&apos;s
          CSRF checks: it carries the batch&apos;s verified <code>Origin</code> and its own{" "}
          <code>x-csrf-token</code> for <code>csrf({"{ doubleSubmit: true }"})</code>
          . A mutation with any other custom header goes alone;{" "}
          <code>createApiClient({"{ batch: { mutations: false } }"})</code> (or{" "}
          <code>apiBatch: {"{ mutations: false }"}</code> on the server) keeps them out.
        </li>
        <li>
          <strong>Forwarded headers.</strong>{" "}
          A call carrying a custom header goes as its own request, unless the app forwards that
          header: list it on both sides —{" "}
          <code>apiBatch: {'{ forwardHeaders: ["x-tenant"] }'}</code> in the config and{" "}
          <code>createApiClient({'{ batch: { forwardHeaders: ["x-tenant"] } }'})</code>{" "}
          (pass that client to <code>useApi</code> as{" "}
          <code>client</code>) — and calls carrying it ride the batch, each item reaching its
          handler with its own value. A value never crosses to another item, and the batch request's
          own copy of the header reaches no item. The items keep the batch request's{" "}
          <code>cookie</code> and <code>authorization</code>{" "}
          (neither can be forwarded, nor can framing headers, <code>origin</code>
          /<code>referer</code>/<code>host</code>, method overrides, headers a proxy, CDN, hosting
          platform or auth proxy sets such as <code>x-forwarded-*</code>,{" "}
          <code>fly-client-ip</code>, <code>x-vercel-*</code> or{" "}
          <code>x-amzn-*</code>, or the app&apos;s <code>rateLimitHeader</code>
          ), and a value with a line break, a control character or over 1024 characters fails the
          whole batch.
        </li>
        <li>
          <strong>In-process on the server.</strong>{" "}
          A call made inside a request never goes over loopback HTTP: it runs through the pipeline
          under the caller's cookies, and with <code>next: {"{ tags }"}</code>{" "}
          it rides the tag-aware cache — <code>revalidateTag</code>{" "}
          purges it. A handler (or the middleware on that call) that reads the visitor's cookie,
          authorization or another inherited header makes the calling render per-visitor: an ISR
          page is not stored and a Cache Components shell turns the enclosing{" "}
          <code>&lt;Suspense&gt;</code> into a per-request hole (see{" "}
          <a href="/docs/data#per-visitor-api-reads">Data &amp; caching</a>).
        </li>
        <li>
          <strong>The wire codec.</strong> A Date, Map, Set, BigInt, URL,{" "}
          <code>undefined</code>, NaN, ±Infinity or -0 in a body or response arrives intact; a
          plain-JSON payload is byte-identical to before.
        </li>
        <li>
          <strong>A remote server, with a bearer.</strong>{" "}
          <code>createApiClient({"{ base, auth }"})</code>{" "}
          points the client at another origin (a Capacitor app calling its server) and sends{" "}
          <code>Authorization: Bearer</code> on every call; a <code>401</code>{" "}
          is retried once after one shared refresh. Pass <code>nativeSession(…)</code> or any{" "}
          <code>{"{ getToken, refresh? }"}</code>. See{" "}
          <a href="/docs/app-backend#the-client">App backend</a>.
        </li>
      </ul>

      <h2>The hook</h2>
      <Code lang="tsx">
        {`"use client";
import { useApi } from "denext";

export function Post({ id }: { id: string }) {
  const { data, error, pending, refetch } = useApi("/api/posts/[id]", "GET", { params: { id } });
  if (pending) return <p>…</p>;
  if (error) return <p>{error.code === "not_found" ? "Gone" : error.message}</p>;
  return <h1 onClick={() => void refetch()}>{data?.title}</h1>;
}

// Suspense mode: the server runs the call in-process inside <Suspense>, records the value under
// the hook's useId(), and the client adopts it — hydration never refetches (Flight routes and
// isomorphic ones, buffered or streamed, an isomorphic soft navigation, and a Cache Components
// (PPR) shell, whose seed is cached with it).
const { data } = useApi("/api/posts/[id]", "GET", { params: { id } }, { suspense: true });

// Refetch when the server revalidates a tag (needs the Live transport):
import { useApiLive } from "denext/live";
const posts = useApiLive("/api/posts", "GET", undefined, { tags: ["posts"] });`}
      </Code>

      <h2>Typed live queries — useSubscription</h2>
      <p>
        A <code>useLive</code>{" "}
        source that validates its input, derives its tags on the server, and gates every recompute:
      </p>
      <Code lang="ts">
        {`// app/live.ts
"use server";
import { defineSubscription } from "denext/server";

export const orderStatus = defineSubscription({
  input: z.object({ id: z.string() }),          // checked on every subscribe → invalid-input
  tags: ({ id }) => [\`order:\${id}\`],           // server-derived; the client's tags are ignored
  authorize: async ({ id }) => (await auth())?.user.id === (await db.orders.owner(id)),
  resolve: ({ id }) => db.orders.status(id),    // re-pushed on revalidateTag("order:…")
});

// a client component
import { useSubscription } from "denext/live";
const { data, error, status } = useSubscription(orderStatus, { id }, { initial });`}
      </Code>
      <p>
        Registering a definition is the live opt-in — no <code>liveReadable</code>, no{" "}
        <code>canSubscribe</code>. The ref is also a plain callable (<code>
          await orderStatus({"{ id }"})
        </code>) so a Server Component can compute <code>initial</code>.
      </p>

      <h2>Server push — createChannel</h2>
      <p>
        Everything above is pull-recompute on a tag invalidation. A channel is the push half:
        arbitrary emits from anywhere on the server, no recompute.
      </p>
      <Code lang="ts">
        {`// app/live.ts
"use server";
import { createChannel } from "denext/server";

export const orderEvents = createChannel<{ status: string }>({
  schema: z.object({ status: z.string() }),          // validated at the PUBLISHER
  authorize: async (_ctx, key) => key === \`user:\${(await auth())?.user.id}\`, // REQUIRED
});

// an action, a webhook, a cron, after() — anywhere:
await orderEvents.publish(\`user:\${userId}\`, { status: "shipped" });

// a client component
import { useChannel } from "denext/live";
const { data: event } = useChannel(orderEvents, \`user:\${userId}\`);`}
      </Code>
      <p>
        <code>authorize</code>{" "}
        is required by construction and runs in the subscriber's session at subscribe time, then
        lazily on traffic once the auth TTL passes (default 300 s); <code>channel.revoke(key)</code>
        {" "}
        ends access immediately, cluster-wide. An unknown channel id is{" "}
        <code>denied</code>, never a distinguishable "unknown". Delivery is at-most-once and
        latest-wins under back-pressure; there is no replay on reconnect (compute a cold-start value
        during SSR). Multi-instance delivery goes through a <code>ChannelTransport</code>:{" "}
        <code>broadcastChannelTransport()</code>{" "}
        for Deno Deploy isolates or workers, or two methods to implement for Redis/NATS.
      </p>

      <h2>What stays plain</h2>
      <p>
        A <code>route.ts</code> that exports a plain <code>GET(req) {"{ … }"}</code>{" "}
        still works, and is still typed when it returns{" "}
        <code>TypedResponse&lt;T&gt;</code>. Two things changed for every route handler:{" "}
        <code>redirect()</code> / <code>notFound()</code> / <code>forbidden()</code> /{" "}
        <code>unauthorized()</code>{" "}
        thrown inside one are now the HTTP responses they name (they used to be a 500), and request
        bodies are capped at 1 MiB (raise or lift with{" "}
        <code>export const maxBodyBytes = N | false</code>).
      </p>
      <p>
        See <code>examples/typed-api</code> for all of it in one runnable app.
      </p>
    </DocsShell>
  );
}
