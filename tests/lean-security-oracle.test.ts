import { assert, assertEquals } from "@std/assert";
import { assertMatchesLeanOracle, gen } from "../packages/lean/oracle.ts";
import { verifyLeanProject } from "../packages/lean/verify.ts";
import { cloneForwardHeaders } from "../src/server/response-headers.ts";
import { uiOriginAllowed } from "../src/ui/security.ts";

const FETCH_DECODES_DEFLATE = typeof Deno !== "undefined" &&
  /-denext\.(?:[2-9]\d|1[7-9]|[1-9]\d{2,})\b/.test(Deno.version?.deno ?? "");

Deno.test("lean-security: Denext core Lean specs pass static proof-hygiene verification", async () => {
  const report = await verifyLeanProject({
    projectRoot: Deno.cwd(),
    dir: "specs/lean",
    staticOnly: true,
    strict: true,
  });

  assertEquals(report.configured, true);
  assertEquals(
    report.ok,
    true,
    `Unexpected Lean diagnostics: ${JSON.stringify(report.diagnostics)}`,
  );
  assertEquals(report.diagnostics.length, 0);

  const theoremNames = report.theorems.map((t) => t.qualifiedName);
  assert(
    theoremNames.includes("DenextSecurity.ResponseHeaders.egress_strips_all_middleware_headers"),
  );
  assert(
    theoremNames.includes("DenextSecurity.ResponseHeaders.fetch_rewrap_strips_transfer_encoding"),
  );
  assert(theoremNames.includes("DenextSecurity.OriginGuard.null_origin_always_rejected"));
  assert(theoremNames.includes("DenextSecurity.OriginGuard.cross_site_always_rejected"));
  assert(
    theoremNames.includes("DenextSecurity.BundleBoundary.validated_graph_isolates_server_only"),
  );

  const kernelNames = report.kernels.map((k) => k.name);
  assert(kernelNames.includes("cloneForwardHeadersSpec"));
  assert(kernelNames.includes("uiOriginAllowedSpec"));
});

/**
 * Direct executable counterpart of `DenextSecurity.ResponseHeaders.cloneForwardHeadersSpec`
 * (`specs/lean/DenextSecurity/ResponseHeaders.lean`).
 */
function cloneForwardHeadersOracle(input: {
  headers: Array<[string, string]>;
  fromFetch: boolean;
  decodesDeflate: boolean;
}): Record<string, string> {
  const out = new Headers(input.headers);
  if (input.fromFetch) {
    out.delete("transfer-encoding");
    const enc = out.get("content-encoding")?.trim().toLowerCase();
    if (enc === "gzip" || enc === "br" || (input.decodesDeflate && enc === "deflate")) {
      out.delete("content-encoding");
      out.delete("content-length");
    }
  }
  return Object.fromEntries([...out.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

Deno.test("lean-security: live cloneForwardHeaders matches ResponseHeaders.lean across 300 seeded cases", async () => {
  const headerNameGen = gen.oneOf([
    "content-type",
    "cache-control",
    "content-encoding",
    "Content-Encoding",
    "content-length",
    "Content-Length",
    "transfer-encoding",
    "Transfer-Encoding",
    "x-custom",
    "etag",
  ]);
  const encodingValGen = gen.oneOf([
    "gzip",
    "GZIP",
    " br ",
    "deflate",
    "zstd",
    "identity",
    "chunked",
    "1234",
    "text/plain",
  ]);

  interface HeaderCase {
    readonly fromFetch: boolean;
    readonly headers: Array<[string, string]>;
  }

  const res = await assertMatchesLeanOracle<HeaderCase, Record<string, string>>({
    name: "ResponseHeaders.cloneForwardHeaders",
    oracle: (input) =>
      cloneForwardHeadersOracle({
        headers: input.headers,
        fromFetch: input.fromFetch,
        decodesDeflate: FETCH_DECODES_DEFLATE,
      }),
    impl: (input) => {
      const response = new Response(null, { headers: input.headers });
      if (input.fromFetch) {
        Object.defineProperty(response, "url", { value: "https://upstream.example/data" });
      }
      const cloned = cloneForwardHeaders(response);
      return Object.fromEntries([...cloned.entries()].sort(([a], [b]) => a.localeCompare(b)));
    },
    cases: [
      {
        fromFetch: true,
        headers: [
          ["content-encoding", "gzip"],
          ["content-length", "42"],
          ["transfer-encoding", "chunked"],
          ["content-type", "application/json"],
        ],
      },
      {
        fromFetch: true,
        headers: [
          ["Content-Encoding", "br"],
          ["Content-Length", "99"],
        ],
      },
      {
        fromFetch: false,
        headers: [
          ["content-encoding", "gzip"],
          ["content-length", "42"],
          ["transfer-encoding", "chunked"],
        ],
      },
    ],
    generator: gen.record({
      fromFetch: gen.bool(),
      headers: gen.array(
        (rng): [string, string] => [headerNameGen(rng), encodingValGen(rng)],
        0,
        6,
      ),
    }),
    count: 300,
    seed: 0x20260432,
  });

  assertEquals(res.checked, 303);
});

/**
 * Direct executable counterpart of `DenextSecurity.OriginGuard.uiOriginAllowedSpec`
 * (`specs/lean/DenextSecurity/OriginGuard.lean`).
 */
function uiOriginAllowedOracle(input: {
  hostAllowed: boolean;
  method: string;
  requestHost: string;
  origin?: string;
  secFetchSite?: string;
}): boolean {
  if (!input.hostAllowed) return false;
  if (input.origin === "null") return false;
  if (input.secFetchSite) {
    const isMut = input.method !== "GET" && input.method !== "HEAD";
    return input.secFetchSite === "same-origin" || (input.secFetchSite === "none" && !isMut);
  }
  if (!input.origin) return true;
  try {
    return new URL(input.origin).host === input.requestHost;
  } catch {
    return false;
  }
}

Deno.test("lean-security: live uiOriginAllowed matches OriginGuard.lean across 300 seeded cases", async () => {
  interface OriginCase {
    readonly hostAllowed: boolean;
    readonly method: string;
    readonly requestHost: string;
    readonly origin?: string;
    readonly secFetchSite?: string;
  }

  const res = await assertMatchesLeanOracle<OriginCase, boolean>({
    name: "OriginGuard.uiOriginAllowed",
    oracle: uiOriginAllowedOracle,
    impl: (input) => {
      const headers = new Headers();
      if (input.origin !== undefined) headers.set("origin", input.origin);
      if (input.secFetchSite !== undefined) headers.set("sec-fetch-site", input.secFetchSite);
      const url = new URL(`http://${input.requestHost}/api/status`);
      const req = new Request(url, { method: input.method, headers });
      return uiOriginAllowed(req, url, () => input.hostAllowed);
    },
    cases: [
      // GHSA-jcc7-9wpm-mj36: Origin: null MUST be rejected even with Sec-Fetch-Site: same-origin!
      {
        hostAllowed: true,
        method: "GET",
        requestHost: "127.0.0.1:4173",
        origin: "null",
        secFetchSite: "same-origin",
      },
      {
        hostAllowed: true,
        method: "POST",
        requestHost: "127.0.0.1:4173",
        origin: "null",
        secFetchSite: "none",
      },
      {
        hostAllowed: false,
        method: "GET",
        requestHost: "evil.example:4173",
        origin: "http://evil.example:4173",
        secFetchSite: "same-origin",
      },
      {
        hostAllowed: true,
        method: "POST",
        requestHost: "127.0.0.1:4173",
        secFetchSite: "none",
      },
      {
        hostAllowed: true,
        method: "GET",
        requestHost: "127.0.0.1:4173",
        secFetchSite: "none",
      },
    ],
    generator: gen.record({
      hostAllowed: gen.bool(0.75),
      method: gen.oneOf(["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"]),
      requestHost: gen.oneOf(["127.0.0.1:4173", "localhost:3000", "evil.test:4173"]),
      origin: gen.optional(
        gen.oneOf([
          "null",
          "http://127.0.0.1:4173",
          "http://localhost:3000",
          "https://evil.example",
          "not-a-url",
        ]),
        0.3,
      ),
      secFetchSite: gen.optional(
        gen.oneOf(["same-origin", "same-site", "cross-site", "none"]),
        0.35,
      ),
    }),
    count: 300,
    seed: 0x2026cafe,
  });

  assertEquals(res.checked, 305);
});
