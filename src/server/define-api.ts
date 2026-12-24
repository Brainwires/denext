// Schema-validated route handlers — the route-handler twin of `defineAction`.
//
// A plain `route.ts` handler is `(Request, { params }) => Response`: its body is whatever
// `req.json()` yields, its query is unparsed, and its errors are hand-built. `defineApi`
// declares the endpoint once — `params` / `query` / `body` / `response` as Standard Schemas
// (Zod, Valibot, ArkType, TypeBox, or a 20-line hand-rolled one; zero denext dependency) plus
// the `errors` it may fail with — and the handler receives PARSED, TYPED input:
//
//   // app/api/posts/[id]/route.ts
//   import { createApi, requireSession } from "denext/server";
//   export const PATCH = createApi().use(requireSession()).define({
//     params: z.object({ id: z.string() }),
//     body: z.object({ title: z.string().min(1) }),
//     response: z.object({ id: z.string(), title: z.string() }),
//     errors: { not_owner: 403 },
//   }, async ({ params, body, fail, ctx }) => {
//     const post = await db.posts.get(params.id);
//     if (post.owner !== ctx.session.user.id) fail("not_owner");  // → 403 { error: { code: "not_owner" } }
//     return db.posts.update(params.id, body);                      // → 200, validated against `response`
//   });
//   // Without middleware the same endpoint is `defineApi(def, handler)`, and `ctx` is `{}`.
//
// A handler may also RETURN `err("code", { message?, data?, fieldErrors?, headers? })` from
// `denext/result` instead of calling `fail()`: the code must be one of `errors` (a type error
// otherwise) and the response is the same envelope `fail()` produces.
//
// Order per request: body cap (handleApi) → middleware → validate params, query, body →
// handler → response validation. Auth and rate-limit middleware therefore reject BEFORE any
// schema runs, so an unauthenticated caller learns nothing about the endpoint's shape. A
// declared `response` schema always runs for a returned VALUE (also in production): a validator
// that strips unknown keys is a data-leak guard (`passwordHash` never leaves), so it must not be
// dev-only. It is skipped when the handler returns a `Response` itself, or `undefined` (a 204).
//
// Middleware composes through `createApi().use(mw)`: each middleware returns a context
// extension (typed accumulation — `use<Ext>` yields `ApiBuilder<Ctx & Ext>`), a `Response` to
// short-circuit, or nothing; it may also throw (`unauthorized()`, an `ApiError`). A middleware
// may carry an `onResponse` hook (`withResponseHook`): after the handler, the hooks run
// innermost first and may replace the response, an `ApiError`'s envelope included.
//
// The generated `.denext/api.ts` reads the definition back off the handler's TYPE (the
// phantom `__api`), so `createApiClient` knows each endpoint's body, query, response, and
// error codes. `handleApi` reads it off the FUNCTION (the `API_META` symbol) for the body cap
// and the redacted-500 path; an OpenAPI plugin does the same through `apiDefinitionOf`.

import type { ApiContext, ApiHandler, HttpMethod } from "./types.ts";
import type { RouteParams } from "../router/segments.ts";
import {
  fieldErrorsFrom,
  isStandardSchema,
  type StandardSchemaV1,
} from "../runtime/define-action.ts";
import {
  ApiError,
  type ApiErrorInit,
  apiErrorResponse,
  ApiValidationError,
  isApiError,
} from "./api-error.ts";
import { currentContext } from "./request-context.ts";
import { json } from "./typed-response.ts";
import { decodeWire, WIRE_HEADER } from "../runtime/wire-codec.ts";
import { isReturnedErr } from "../runtime/result-brand.ts";
import type { Err } from "../result.ts";
import type { IsAny } from "../runtime/api-infer.ts";

/**
 * How a declared error code maps to HTTP: a status, or a status with a default message. The
 * object form may also list the response `headers` the error carries (name → description, e.g.
 * `{ "retry-after": "Seconds until the window resets" }`) — documentation only, which
 * `@denext/openapi` renders on that status's response; set the header itself with
 * `fail(code, { headers })`.
 */
export type ErrorSpec = number | {
  status: number;
  message?: string;
  headers?: Record<string, string>;
};

/** What an endpoint declares: its schemas, error codes, and per-method body cap. */
export interface ApiDefinition {
  /** One-line summary (for generated docs / OpenAPI). */
  summary?: string;
  /** Longer description (for generated docs / OpenAPI). */
  description?: string;
  /**
   * The OpenAPI security requirement(s) for this endpoint — `[{ bearerAuth: [] }]` to require a
   * declared scheme, `[]` to mark it explicitly public. Doc-only metadata (like {@link summary}):
   * `@denext/openapi` reads it to render the lock / "Authorize" button, but it does NOT enforce
   * anything — apply middleware (`createApi().use(requireSession())`) to actually reject requests.
   * Takes precedence over the plugin's document-level `security`. See `@denext/openapi`.
   */
  security?: Record<string, string[]>[];
  /** Validates the route's dynamic params (`{ id: "7" }`). */
  params?: StandardSchemaV1;
  /** Validates the query string as a record (repeated keys become arrays). */
  query?: StandardSchemaV1;
  /** Validates the JSON request body. Declaring it requires `content-type: application/json`. */
  body?: StandardSchemaV1;
  /** Validates (and strips) the VALUE the handler returns before it is serialized (a returned `Response` or `undefined` bypasses it). */
  response?: StandardSchemaV1;
  /** The error codes the handler may `fail()` with, each mapped to a status. */
  errors?: Record<string, ErrorSpec>;
  /** Per-method body cap in bytes (`false` = unbounded). Overrides the module and app caps. */
  maxBodyBytes?: number | false;
}

/** The value a Standard Schema produces. */
export type SchemaOutput<S> = S extends StandardSchemaV1<infer O> ? O : never;

/** The value a Standard Schema accepts (what a client must send); its output when unknown. */
export type SchemaInput<S> = S extends { "~standard": { types?: { input: infer I } } }
  ? (unknown extends I ? SchemaOutput<S> : I)
  : never;

/** The error codes an endpoint declares (`keyof def.errors`). */
export type ApiErrorCodes<D extends ApiDefinition> = D extends { errors: infer E }
  ? keyof E & string
  : never;

/** The query string as a record: repeated keys become arrays. */
export type QueryRecord = Record<string, string | string[]>;

/** What a `defineApi` handler receives: parsed input, the request, the middleware context. */
export interface ApiHandlerInput<D extends ApiDefinition, Ctx extends object> {
  /** The dynamic params — validated when `def.params` is declared, else the raw record. */
  params: D["params"] extends StandardSchemaV1 ? SchemaOutput<D["params"]> : RouteParams;
  /** The query record — validated when `def.query` is declared. */
  query: D["query"] extends StandardSchemaV1 ? SchemaOutput<D["query"]> : QueryRecord;
  /** The parsed JSON body — validated when `def.body` is declared, else `undefined`. */
  body: D["body"] extends StandardSchemaV1 ? SchemaOutput<D["body"]> : undefined;
  /** The (body-capped, adapted) request, for headers/cookies/streaming. */
  request: Request;
  /** What the middleware chain accumulated (`{}` with no middleware). */
  ctx: Ctx;
  /** Fail with one of the endpoint's declared codes (typed): throws the matching `ApiError`. */
  fail(code: ApiErrorCodes<D>, init?: ApiErrorInit): never;
}

/**
 * A failure a handler may RETURN instead of calling `fail()`: `err(code, init?)` from
 * `denext/result`, with `code` one of the endpoint's declared `errors`.
 */
export type ApiErr<D extends ApiDefinition> = Err<ApiErrorCodes<D>, ApiErrorInit | undefined>;

/**
 * What a handler may return: a value matching `def.response` (or anything), a `Response`, or
 * an {@link ApiErr}.
 */
export type ApiHandlerResult<D extends ApiDefinition> = D extends { response: infer S }
  ? SchemaInput<S> | Response | ApiErr<D>
  : unknown;

/**
 * `unknown` when every `err(...)` a handler returns uses a declared code; otherwise a type the
 * handler can't satisfy, whose one key names the offending code — so `return err("typo")` is a
 * compile error even on an endpoint without a `response` schema. A handler whose result is
 * `any` (an untyped `JSON.parse` / `res.json()`) can't be told apart from an `err()`, so it is
 * accepted rather than reported as an undeclared code.
 */
export type ApiErrGuard<D extends ApiDefinition, R> = IsAny<Awaited<R>> extends true ? unknown
  : Exclude<Extract<Awaited<R>, Err<unknown, unknown>>, ApiErr<D>> extends infer U
    ? [U] extends [never] ? unknown
    : {
      readonly "denext: err() code is not declared in this endpoint's `errors`": U extends
        Err<infer C, unknown> ? C : never;
    }
  : never;

/**
 * The route handler `defineApi` returns: a plain {@link ApiHandler} at runtime, carrying the
 * definition and the handler's result type as a phantom for the typed-API-client generator.
 */
export interface ApiRouteHandler<D extends ApiDefinition, R> extends ApiHandler {
  /** Phantom — never present at runtime; read by the generated `ApiSchema`. */
  readonly __api?: { def: D; result: R };
}

/** What a middleware receives. */
export interface ApiMiddlewareInput<Ctx extends object> {
  /** The (body-capped, adapted) request. */
  request: Request;
  /** The raw dynamic params. */
  params: RouteParams;
  /** The context accumulated by earlier middleware. */
  ctx: Ctx;
  /** The HTTP method. */
  method: HttpMethod;
}

/**
 * The optional "after" half of an {@link ApiMiddleware}: `onResponse` sees the response the
 * endpoint produced and may return a replacement (to sign it, add headers, rewrite it) or
 * nothing to keep it. Its `input.ctx` is the context the chain accumulated, this middleware's
 * own extension included.
 */
export interface ApiMiddlewareHooks<Ctx extends object> {
  /**
   * Runs after the handler, once per request, for every middleware whose "before" half ran to
   * completion (returned an extension or nothing): innermost first, so the outermost middleware
   * sees — and may replace — the final answer last. It also sees the error envelope of an
   * `ApiError` thrown past it (`fail()`, a returned `err()`, a validation failure, an inner
   * middleware's refusal) and the `Response` an inner middleware short-circuited with. An
   * unknown throw (the redacted 500) and a control signal (`redirect()`, `notFound()`) skip the
   * hooks. A hook that throws ends the chain; the dispatch seam answers as for a handler throw.
   *
   * @param input The request, params, method and accumulated context.
   * @param response The response so far (read its body through `response.clone()` if it must
   * still be sent).
   * @returns A replacement response, or nothing to keep `response`.
   */
  onResponse?(
    input: ApiMiddlewareInput<Ctx>,
    response: Response,
  ): Response | void | Promise<Response | void>;
}

/**
 * A middleware: its "before" half returns an object to extend the context (typed), a
 * `Response` to short-circuit, or nothing, and may throw (`unauthorized()`, an `ApiError`) to
 * fail. An optional `onResponse` hook ({@link ApiMiddlewareHooks}) runs after the handler;
 * attach one with {@link withResponseHook}.
 */
export type ApiMiddleware<Ctx extends object, Ext extends object = Record<never, never>> =
  & ((
    input: ApiMiddlewareInput<Ctx>,
  ) => Ext | Response | void | Promise<Ext | Response | void>)
  & ApiMiddlewareHooks<Ctx & Ext>;

/**
 * Give a middleware an `onResponse` hook (see {@link ApiMiddlewareHooks}): it runs after the
 * handler, innermost first, and may replace the response — sign it, add headers — error
 * envelopes included. Pass `() => undefined` as `mw` for a middleware that only acts on the way
 * out. The hook changes no documentation: `@denext/openapi` output is the same with or without it.
 *
 *   const signed = withResponseHook(() => undefined, async (_input, res) => {
 *     const headers = new Headers(res.headers);
 *     headers.set("x-signature", await sign(await res.clone().arrayBuffer()));
 *     return new Response(res.body, { status: res.status, headers });
 *   });
 *   export const GET = createApi().use(signed).define({}, () => ({ ok: true }));
 *
 * @param mw The middleware's "before" half (its docs tags are kept).
 * @param onResponse The hook.
 * @returns The same middleware, carrying the hook.
 */
export function withResponseHook<Ctx extends object, Ext extends object>(
  mw: (input: ApiMiddlewareInput<Ctx>) => Ext | Response | void | Promise<Ext | Response | void>,
  onResponse: NonNullable<ApiMiddlewareHooks<Ctx & Ext>["onResponse"]>,
): ApiMiddleware<Ctx, Ext> {
  const tagged = mw as ApiMiddleware<Ctx, Ext>;
  tagged.onResponse = onResponse;
  return tagged;
}

/** OpenAPI metadata a middleware contributes to every endpoint it guards (read by `@denext/openapi`). */
export interface ApiMiddlewareDocs {
  /**
   * The OpenAPI security requirement applying this middleware documents — e.g.
   * `[{ bearerAuth: [] }]`. It is folded into the endpoint's `security` (unless the definition
   * sets `security` itself), so `createApi().use(<tagged>).define(...)` marks the operation
   * secured in the document without repeating it.
   */
  security?: Record<string, string[]>[];
  /**
   * The error codes the middleware may fail with (`{ csrf_failed: 403 }`). They are folded into
   * the endpoint's `errors` (a code the definition declares itself keeps its own spec), so
   * `@denext/openapi` lists them with the endpoint's own responses.
   */
  errors?: Record<string, ErrorSpec>;
}

/** The symbol under which a middleware carries its {@link ApiMiddlewareDocs}. */
const MIDDLEWARE_DOCS: unique symbol = Symbol.for("denext.api.middlewareDocs") as never;

/**
 * Tag a middleware so applying it also DOCUMENTS its OpenAPI requirement: an endpoint built with
 * `createApi().use(documentsSecurity(mw, [{ bearerAuth: [] }])).define(...)` is marked secured in
 * the generated document with no `security` on the definition — one declaration both enforces
 * (the middleware) and documents (this tag). A `security` on the definition still overrides it,
 * and `@denext/openapi` must declare the scheme (`securitySchemes`) for the "Authorize" button.
 *
 * @param mw The middleware to tag.
 * @param security The requirement(s) it documents (`[{ scheme: [] }]`; `[]` documents nothing).
 * @returns The same middleware, tagged.
 */
export function documentsSecurity<M extends ApiMiddleware<object, object>>(
  mw: M,
  security: Record<string, string[]>[],
): M {
  return tagMiddlewareDocs(mw, { security });
}

/**
 * Tag a middleware so applying it also DOCUMENTS the error responses it answers with: an endpoint
 * built with `createApi().use(documentsErrors(mw, { quota_exceeded: 402 })).define(...)` lists
 * them in its generated OpenAPI document (and its `x-denext-errors`) beside its own `errors`,
 * with no repetition in the definition. A code the definition declares itself keeps its own spec.
 * The first-party middleware (`requireSession`, `requireBearer`, `rateLimit`, `csrf`) document
 * theirs already.
 *
 * @param mw The middleware to tag.
 * @param errors The codes it may fail with, each a status or `{ status, message?, headers? }`.
 * @returns The same middleware, tagged.
 */
export function documentsErrors<M extends ApiMiddleware<object, object>>(
  mw: M,
  errors: Record<string, ErrorSpec>,
): M {
  const slot = mw as unknown as Record<symbol, ApiMiddlewareDocs>;
  return tagMiddlewareDocs(mw, { errors: { ...slot[MIDDLEWARE_DOCS]?.errors, ...errors } });
}

/**
 * Merge `docs` into the {@link ApiMiddlewareDocs} a middleware carries (first-party middleware
 * documents its error codes this way; {@link documentsSecurity} its security requirement).
 *
 * @param mw The middleware to tag.
 * @param docs What applying it documents.
 * @returns The same middleware, tagged.
 */
export function tagMiddlewareDocs<M extends ApiMiddleware<object, object>>(
  mw: M,
  docs: ApiMiddlewareDocs,
): M {
  const slot = mw as unknown as Record<symbol, ApiMiddlewareDocs>;
  slot[MIDDLEWARE_DOCS] = { ...slot[MIDDLEWARE_DOCS], ...docs };
  return mw;
}

/** The error codes a middleware chain documents, or `undefined` when none does. */
function middlewareErrors(
  chain: readonly ApiMiddleware<object, object>[],
): Record<string, ErrorSpec> | undefined {
  let out: Record<string, ErrorSpec> | undefined;
  for (const mw of chain) {
    const errors = (mw as unknown as Record<symbol, ApiMiddlewareDocs>)[MIDDLEWARE_DOCS]?.errors;
    if (errors) out = { ...out, ...errors };
  }
  return out;
}

/**
 * The security requirement a middleware chain documents (via {@link documentsSecurity}). A chain
 * is conjunctive (every middleware must pass), while each middleware's array is a disjunction
 * (alternatives). So the documented requirement is the **cartesian product** — AND distributed
 * over OR: a `(A | B)` middleware chained with a `C` middleware documents as `[{A,C}, {B,C}]`,
 * and one tagged middleware is reproduced verbatim. `undefined` when nothing is tagged; an empty
 * (`[]`) tag documents nothing and is skipped.
 */
function middlewareSecurity(
  chain: readonly ApiMiddleware<object, object>[],
): Record<string, string[]>[] | undefined {
  const tagged = chain
    .map((mw) => (mw as unknown as Record<symbol, ApiMiddlewareDocs>)[MIDDLEWARE_DOCS]?.security)
    .filter((s): s is Record<string, string[]>[] => Array.isArray(s) && s.length > 0);
  if (tagged.length === 0) return undefined;
  let product: Record<string, string[]>[] = [{}];
  for (const alternatives of tagged) {
    product = product.flatMap((base) => alternatives.map((req) => ({ ...base, ...req })));
  }
  return product;
}

/** A chain of middleware with a typed accumulated context, ending in `.define()`. */
export interface ApiBuilder<Ctx extends object> {
  /** Append a middleware; its returned extension joins the context type. */
  use<Ext extends object>(mw: ApiMiddleware<Ctx, Ext>): ApiBuilder<Ctx & Ext>;
  /** Define the endpoint: its schemas/errors and the handler over the parsed input. */
  define<const D extends ApiDefinition, R extends ApiHandlerResult<D>>(
    def: D,
    handler: ((input: ApiHandlerInput<D, Ctx>) => R | Promise<R>) & ApiErrGuard<D, R>,
  ): ApiRouteHandler<D, R>;
}

/** The metadata attached to a `defineApi` handler (what `handleApi` and plugins read). */
export interface ApiRouteMeta {
  /** The endpoint definition. */
  def: ApiDefinition;
  /** The middleware chain, in order. */
  middleware: readonly ApiMiddleware<object, object>[];
}

/** The symbol under which a `defineApi` handler carries its {@link ApiRouteMeta}. */
const API_META: unique symbol = Symbol.for("denext.api") as never;

/**
 * Start a middleware chain for one or more endpoints:
 * `const authed = createApi().use(requireSession()); export const GET = authed.define(...)`.
 *
 * @returns A builder with an empty context.
 */
export function createApi(): ApiBuilder<Record<never, never>> {
  return builder([]);
}

/**
 * Define a schema-validated route handler with no middleware
 * (`createApi().define(def, handler)`). Export it as the method: `export const POST = defineApi(…)`.
 *
 * @param def The endpoint definition (schemas, error codes).
 * @param handler Runs over the parsed, typed input.
 * @returns A route handler `handleApi` dispatches like any other.
 */
export function defineApi<const D extends ApiDefinition, R extends ApiHandlerResult<D>>(
  def: D,
  handler:
    & ((input: ApiHandlerInput<D, Record<never, never>>) => R | Promise<R>)
    & ApiErrGuard<D, R>,
): ApiRouteHandler<D, R> {
  return createApi().define(def, handler);
}

/**
 * The definition + middleware attached to a `defineApi` handler, or `undefined` for a plain
 * function. The seam `handleApi` reads (body cap, error redaction) and the accessor an
 * OpenAPI/docs plugin uses to describe an app's endpoints.
 *
 * @param handler A route module export.
 * @returns The metadata, or `undefined`.
 */
export function apiDefinitionOf(handler: unknown): ApiRouteMeta | undefined {
  if (typeof handler !== "function") return undefined;
  return (handler as { [API_META]?: ApiRouteMeta })[API_META];
}

// ── Runtime ──────────────────────────────────────────────────────────────────

function builder<Ctx extends object>(
  chain: readonly ApiMiddleware<object, object>[],
): ApiBuilder<Ctx> {
  return {
    use(mw) {
      return builder([...chain, mw as unknown as ApiMiddleware<object, object>]);
    },
    define(def, handler) {
      // A tagged middleware documents its OpenAPI requirement; fold it in unless the definition
      // declares `security` itself (an explicit `security: []` therefore forces "public").
      const documented = def.security === undefined ? middlewareSecurity(chain) : undefined;
      // Error codes a middleware documents join the definition's (its own spec wins on a clash).
      const chainErrors = middlewareErrors(chain);
      const effectiveDef = documented || chainErrors
        ? {
          ...def,
          ...(documented ? { security: documented } : {}),
          ...(chainErrors ? { errors: { ...chainErrors, ...def.errors } } : {}),
        }
        : def;
      const meta: ApiRouteMeta = { def: effectiveDef, middleware: chain };
      const run: ApiHandler = (request, context) =>
        runDefined(meta, request, context, handler as unknown as DefinedHandler);
      Object.defineProperty(run, API_META, { value: meta });
      return run as ApiRouteHandler<typeof def, Awaited<ReturnType<typeof handler>>>;
    },
  };
}

type DefinedHandler = (input: ApiHandlerInput<ApiDefinition, object>) => unknown;

/** One request through a defined endpoint: middleware → validation → handler → response. */
async function runDefined(
  meta: ApiRouteMeta,
  request: Request,
  context: ApiContext,
  handler: DefinedHandler,
): Promise<Response> {
  const params: RouteParams = { ...context.params };
  const method = request.method.toUpperCase() as HttpMethod;
  const base = { request, params, method };
  // The middleware whose "before" half completed and that carry an `onResponse` hook, in order.
  const hooked: ApiMiddleware<object, object>[] = [];
  const state = { ctx: {} as object };
  let response: Response;
  try {
    response = await runChain(meta, base, state, hooked, handler);
  } catch (err) {
    // With no hook to run, a throw keeps its path to the dispatch seam untouched.
    if (hooked.length === 0 || !isApiError(err)) throw err;
    response = apiErrorResponse(err, currentContext()?.requestId);
  }
  if (hooked.length === 0) return response;
  return await runResponseHooks(hooked, { ...base, ctx: state.ctx }, response);
}

/** Middleware, then validation and the handler; a short-circuit `Response` ends it early. */
async function runChain(
  meta: ApiRouteMeta,
  base: { request: Request; params: RouteParams; method: HttpMethod },
  state: { ctx: object },
  hooked: ApiMiddleware<object, object>[],
  handler: DefinedHandler,
): Promise<Response> {
  if (meta.middleware.length > 0) {
    const short = await runMiddleware(meta.middleware, base, state, hooked);
    if (short) return short;
  }
  const { request, params } = base;
  const { ctx } = state;
  const { def } = meta;
  // Erased generics: the concrete shapes are whatever the schemas produced.
  const rawQuery = queryRecord(request);
  const input = {
    params: def.params ? await parseSection(def.params, params, "params") : params,
    query: def.query ? await parseSection(def.query, rawQuery, "query") : rawQuery,
    body: def.body ? await parseSection(def.body, await readJsonBody(request), "body") : undefined,
    request,
    ctx,
    fail: (code: string, init?: ApiErrorInit) => failWith(def, code, init),
  } as unknown as ApiHandlerInput<ApiDefinition, object>;
  const result = await handler(input);
  // A returned `err(code, init?)` is the same failure `fail(code, init)` throws.
  if (isReturnedErr(result)) failWith(def, String(result.error), result.details as ApiErrorInit);
  return await respond(def, result);
}

/**
 * Run the chain: an extension merges into `state.ctx`; a `Response` ends the request (returned).
 * Each middleware that completes and carries an `onResponse` hook is pushed onto `hooked`.
 */
async function runMiddleware(
  chain: readonly ApiMiddleware<object, object>[],
  base: { request: Request; params: RouteParams; method: HttpMethod },
  state: { ctx: object },
  hooked: ApiMiddleware<object, object>[],
): Promise<Response | undefined> {
  for (const mw of chain) {
    const out = await mw({ ...base, ctx: state.ctx });
    if (out instanceof Response) return out;
    if (out && typeof out === "object") state.ctx = { ...state.ctx, ...out };
    if (typeof mw.onResponse === "function") hooked.push(mw);
  }
  return undefined;
}

/** The `onResponse` hooks, innermost first; each may replace the response. */
async function runResponseHooks(
  hooked: readonly ApiMiddleware<object, object>[],
  input: ApiMiddlewareInput<object>,
  response: Response,
): Promise<Response> {
  let out = response;
  for (let i = hooked.length - 1; i >= 0; i--) {
    const replaced = await hooked[i].onResponse!(input, out);
    if (replaced instanceof Response) out = replaced;
  }
  return out;
}

/** Validate one request section (sync-first; skips async wrapper when schema is absent or sync). */
function parseSection<T>(
  schema: StandardSchemaV1 | undefined,
  raw: T,
  source: "params" | "query" | "body",
): unknown {
  if (!schema) return raw;
  if (!isStandardSchema(schema)) {
    throw new TypeError(`defineApi: \`${source}\` is not a Standard Schema`);
  }
  const result = schema["~standard"].validate(raw);
  if (result instanceof Promise) return result.then((r) => unwrapSection(r, source));
  return unwrapSection(result, source);
}

function unwrapSection(
  result: Awaited<ReturnType<StandardSchemaV1["~standard"]["validate"]>>,
  source: "params" | "query" | "body",
): unknown {
  if (result.issues) throw new ApiValidationError(source, fieldErrorsFrom(result.issues));
  return result.value;
}

/** The query string as a record; a key repeated becomes an array of its values. */
function queryRecord(request: Request): QueryRecord {
  const out: QueryRecord = Object.create(null);
  const url = request.url;
  const q = url.indexOf("?");
  if (q === -1) return out;
  const hash = url.indexOf("#", q + 1);
  const search = hash === -1 ? url.slice(q + 1) : url.slice(q + 1, hash);
  if (search.length === 0) return out;
  for (const [k, v] of new URLSearchParams(search)) {
    if (!Object.hasOwn(out, k)) out[k] = v;
    else {
      const prev = out[k];
      if (Array.isArray(prev)) prev.push(v);
      else out[k] = [prev, v];
    }
  }
  return out;
}

/** The JSON body of a request whose endpoint declares `body`; an empty body is `undefined`. */
async function readJsonBody(request: Request): Promise<unknown> {
  const ct = request.headers.get("content-type") ?? "";
  // Match exact media-type essence (before any `;` parameter) so a CORS-safelisted header like
  // `text/plain; x=application/json` cannot slip past browser preflight (Hono GHSA-j3r2-rrfw-mq2r).
  const mediaType = ct.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json" && !mediaType.endsWith("+json")) {
    throw new ApiError(400, "bad_request", { message: "expected an application/json body" });
  }
  const text = await request.text(); // reads through the body cap (→ 413 on overflow)
  if (text.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, "bad_request", { message: "malformed JSON body" });
  }
  // A codec-flagged body (a Date / Map / BigInt from the typed client) is decoded before the
  // schema sees it; a malformed tag is the WireCodecError → handleApi's 400.
  return request.headers.get(WIRE_HEADER) === "1" ? decodeWire(parsed) : parsed;
}

/** `fail(code)`: the declared status/message for `code`, merged with the caller's init. */
function failWith(def: ApiDefinition, code: string, init: ApiErrorInit = {}): never {
  const spec = def.errors?.[code];
  const status = typeof spec === "number" ? spec : spec?.status ?? 400;
  const message = init.message ?? (typeof spec === "object" ? spec.message : undefined) ?? code;
  throw new ApiError(status, code, { ...init, message });
}

/** A returned `Response` passes through; a value is validated (when declared) and JSON-encoded. */
async function respond(def: ApiDefinition, result: unknown): Promise<Response> {
  if (result instanceof Response) return result;
  if (result === undefined) return new Response(null, { status: 204 });
  if (!def.response) return json(result);
  const schema = def.response;
  if (!isStandardSchema(schema)) {
    throw new TypeError("defineApi: `response` is not a Standard Schema");
  }
  const checked = await schema["~standard"].validate(result);
  if (checked.issues) {
    // A server bug (the handler returned the wrong shape), not a client error: redacted 500.
    const fields = Object.entries(fieldErrorsFrom(checked.issues)).map(([k, m]) => `${k}: ${m}`);
    throw new Error(`defineApi: response failed validation — ${fields.join("; ")}`);
  }
  return json(checked.value);
}
