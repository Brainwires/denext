import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  assertMatchesLeanOracle,
  assertMatchesLeanStateMachine,
  createLeanOracleClient,
  gen,
  type LeanOracleClient,
  shrink,
} from "../packages/lean/oracle.ts";
import { DEFAULT_LEAN_HOST, verifyLeanProject } from "../packages/lean/verify.ts";
import { cloneForwardHeaders } from "../src/server/response-headers.ts";
import { uiOriginAllowed } from "../src/ui/security.ts";
import { safeEntryPath, symlinkStaysInside } from "../src/build/safe-extract.ts";
import { sameOriginUpgrade, verifyOrigin } from "../src/server/origin-check.ts";
import { compareSpecificity, type Segment, type SegmentKind } from "../src/router/segments.ts";
import { inMemoryRateLimitStore } from "../src/server/rate-limit-store.ts";

const FETCH_DECODES_DEFLATE = typeof Deno !== "undefined" &&
  /-denext\.(?:[2-9]\d|1[7-9]|[1-9]\d{2,})\b/.test(Deno.version?.deno ?? "");

const REQUIRE_LEAN = Deno.env.get("DENEXT_REQUIRE_LEAN") === "1";

const SPECS_DIR = join(Deno.cwd(), "specs", "lean");
const ORACLE_BIN = join(
  SPECS_DIR,
  ".lake",
  "build",
  "bin",
  Deno.build.os === "windows" ? "denext-security-oracle.exe" : "denext-security-oracle",
);

async function hasLeanToolchain(): Promise<boolean> {
  return (await DEFAULT_LEAN_HOST.locateLake(undefined, SPECS_DIR)) !== null;
}

const LEAN_AVAILABLE = await hasLeanToolchain();

if (REQUIRE_LEAN && !LEAN_AVAILABLE) {
  throw new Error(
    "DENEXT_REQUIRE_LEAN=1 is set, but `lake` was not found on PATH or in ~/.elan/bin.",
  );
}

let oracleBuilt = false;

/**
 * Run a test body against the compiled Lean 4 `denext-security-oracle` binary.
 * Ensures `lake build` has run at least once in this process so edits are never stale.
 */
async function withCompiledOracle<T>(fn: (client: LeanOracleClient) => Promise<T>): Promise<T> {
  if (!oracleBuilt) {
    const lake = await DEFAULT_LEAN_HOST.locateLake(undefined, SPECS_DIR);
    if (!lake) {
      throw new Error("lake binary not found on PATH or in ~/.elan/bin");
    }
    const build = await DEFAULT_LEAN_HOST.run(lake, ["build"], SPECS_DIR);
    if (!build.success) {
      throw new Error(`lake build failed:\n${build.stderr}\n${build.stdout}`);
    }
    oracleBuilt = true;
  }
  const client = createLeanOracleClient({ binaryPath: ORACLE_BIN, cwd: SPECS_DIR });
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

// ============================================================================
// 1. Formal Verification Gate (Static Hygiene + Real Lean 4 Compiler + Axioms)
// ============================================================================

Deno.test("lean-security: Denext core Lean specs pass proof-hygiene & kernel verification", async () => {
  const report = await verifyLeanProject({
    projectRoot: Deno.cwd(),
    dir: "specs/lean",
    staticOnly: !LEAN_AVAILABLE,
    strict: true,
  });

  assertEquals(report.configured, true);
  assertEquals(
    report.ok,
    true,
    `Unexpected Lean diagnostics: ${JSON.stringify(report.diagnostics)}`,
  );
  assertEquals(report.diagnostics.length, 0);
  if (LEAN_AVAILABLE) oracleBuilt = true;

  const theoremNames = report.theorems.map((t) => t.qualifiedName);
  for (
    const expected of [
      "DenextSecurity.ResponseHeaders.egress_strips_all_middleware_headers",
      "DenextSecurity.ResponseHeaders.fetch_rewrap_strips_transfer_encoding",
      "DenextSecurity.OriginGuard.null_origin_always_rejected",
      "DenextSecurity.OriginGuard.cross_site_always_rejected",
      "DenextSecurity.BundleBoundary.validated_graph_isolates_server_only",
      "DenextSecurity.SafeExtract.nul_entry_always_rejected",
      "DenextSecurity.SafeExtract.normalize_segments_rejects_dotdot",
      "DenextSecurity.SafeExtract.walk_depth_zero_rejects_dotdot",
      "DenextSecurity.ServerActionCsrf.missing_host_always_rejected",
      "DenextSecurity.ServerActionCsrf.http_downgrade_on_known_https_rejected",
      "DenextSecurity.ServerActionCsrf.canonical_https_overrides_proxy",
      "DenextSecurity.ServerActionCsrf.upgrade_missing_origin_rejected",
      "DenextSecurity.RoutePrecedence.compare_refl",
      "DenextSecurity.RoutePrecedence.compare_antisymm",
      "DenextSecurity.RoutePrecedence.static_beats_dynamic",
      "DenextSecurity.RateLimitWindow.evict_never_drops_locked_out_key",
      "DenextSecurity.RateLimitWindow.increment_open_window_preserves_resetAt",
    ]
  ) {
    assert(theoremNames.includes(expected), `missing theorem: ${expected}`);
  }

  const kernelNames = report.kernels.map((k) => k.name);
  for (
    const expected of [
      "cloneForwardHeadersSpec",
      "uiOriginAllowedSpec",
      "safeEntryPathSpec",
      "symlinkStaysInsideSpec",
      "verifyOriginSpec",
      "sameOriginUpgradeSpec",
      "compareSpecificitySpec",
      "rateLimitStepSpec",
    ]
  ) {
    assert(kernelNames.includes(expected), `missing kernel: ${expected}`);
  }
});

// ============================================================================
// 2. Compiled Lean 4 Differential & Stateful Oracle Suite
//    (Runs directly against the compiled Lean 4 binary whenever `lake` is present,
//     and is mandatory under `DENEXT_REQUIRE_LEAN=1` in CI.)
// ============================================================================

Deno.test({
  name: "lean-security (compiled binary): ResponseHeaders.cloneForwardHeaders matches Lean oracle",
  ignore: !LEAN_AVAILABLE,
  fn: async () => {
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

    await withCompiledOracle(async (oracle) => {
      const res = await assertMatchesLeanOracle<HeaderCase, Record<string, string>>({
        name: "ResponseHeaders.cloneForwardHeaders (compiled Lean)",
        oracle: async (input) => {
          // Normalize via Web Headers first so duplicate names match Fetch's combined header list.
          const normalized = [...new Headers(input.headers).entries()];
          const out = await oracle.call<
            { headers: Array<[string, string]>; fromFetch: boolean; decodesDeflate: boolean },
            Array<[string, string]>
          >("cloneForwardHeaders", {
            headers: normalized,
            fromFetch: input.fromFetch,
            decodesDeflate: FETCH_DECODES_DEFLATE,
          });
          return Object.fromEntries(out.sort(([a], [b]) => a.localeCompare(b)));
        },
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
        shrink: shrink.record<HeaderCase>({
          headers: shrink.array(),
        }),
        count: 400,
        seed: 0x20260432,
      });
      assertEquals(res.checked, 403);
    });
  },
});

Deno.test({
  name: "lean-security (compiled binary): OriginGuard.uiOriginAllowed matches Lean oracle",
  ignore: !LEAN_AVAILABLE,
  fn: async () => {
    interface OriginCase {
      readonly hostAllowed: boolean;
      readonly method: string;
      readonly requestHost: string;
      readonly origin?: string;
      readonly secFetchSite?: string;
    }

    await withCompiledOracle(async (oracle) => {
      const res = await assertMatchesLeanOracle<OriginCase, boolean>({
        name: "OriginGuard.uiOriginAllowed (compiled Lean)",
        oracle: (input) => {
          let originHost: string | null = null;
          if (input.origin) {
            try {
              originHost = new URL(input.origin).host;
            } catch {
              originHost = null;
            }
          }
          return oracle.call("uiOriginAllowed", {
            hostAllowed: input.hostAllowed,
            method: input.method,
            requestHost: input.requestHost,
            origin: input.origin ?? null,
            originHost,
            secFetchSite: input.secFetchSite ?? null,
          });
        },
        impl: (input) => {
          const headers = new Headers();
          if (input.origin !== undefined) headers.set("origin", input.origin);
          if (input.secFetchSite !== undefined) headers.set("sec-fetch-site", input.secFetchSite);
          const url = new URL(`http://${input.requestHost}/api/status`);
          const req = new Request(url, { method: input.method, headers });
          return uiOriginAllowed(req, url, () => input.hostAllowed);
        },
        cases: [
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
        count: 400,
        seed: 0x20260433,
      });
      assertEquals(res.checked, 405);
    });
  },
});

Deno.test({
  name:
    "lean-security (compiled binary): BundleBoundary isolation holds across 300 random module graphs",
  ignore: !LEAN_AVAILABLE,
  fn: async () => {
    type Role = "serverOnly" | "shared" | "client";
    interface GraphCase {
      readonly roles: Role[];
      readonly edges: Array<[number, number]>;
    }

    function computeClientBundle(roles: Role[], edges: Array<[number, number]>): number[] {
      const visited = new Set<number>();
      const queue: number[] = [];
      for (let i = 0; i < roles.length; i++) {
        if (roles[i] === "client") {
          visited.add(i);
          queue.push(i);
        }
      }
      while (queue.length > 0) {
        const u = queue.shift()!;
        for (const [from, to] of edges) {
          if (from === u && !visited.has(to)) {
            visited.add(to);
            queue.push(to);
          }
        }
      }
      return [...visited].sort((a, b) => a - b);
    }

    await withCompiledOracle(async (oracle) => {
      const res = await assertMatchesLeanOracle<GraphCase, boolean>({
        name: "BundleBoundary.bundleBoundaryValid (compiled Lean)",
        oracle: (input) => {
          const inClient = computeClientBundle(input.roles, input.edges);
          return oracle.call("bundleBoundaryValid", {
            inClient,
            roles: input.roles,
            edges: input.edges,
          });
        },
        impl: (input) => {
          // A client-reachable BFS graph is valid iff no edge from a client-reachable node lands on serverOnly.
          const inClient = new Set(computeClientBundle(input.roles, input.edges));
          for (const [from, to] of input.edges) {
            if (inClient.has(from) && input.roles[to] === "serverOnly") return false;
          }
          return true;
        },
        generator: (rng) => {
          const n = rng.int(2, 8);
          const roles: Role[] = [];
          for (let i = 0; i < n; i++) roles.push(rng.pick(["serverOnly", "shared", "client"]));
          const edgeCount = rng.int(0, n * 2);
          const edges: Array<[number, number]> = [];
          for (let i = 0; i < edgeCount; i++) {
            edges.push([rng.int(0, n - 1), rng.int(0, n - 1)]);
          }
          return { roles, edges };
        },
        count: 300,
        seed: 0x20260434,
      });
      assertEquals(res.checked, 300);
    });
  },
});

Deno.test({
  name:
    "lean-security (compiled binary): SafeExtract.safeEntryPath & symlinkStaysInside match Lean oracle",
  ignore: !LEAN_AVAILABLE,
  fn: async () => {
    const segGen = gen.oneOf([
      "",
      ".",
      "..",
      "bin",
      "lib",
      "deno",
      "a\\b",
      "a:b",
      "C:",
      "bad\x00name",
      "normal-file.txt",
    ]);

    await withCompiledOracle(async (oracle) => {
      const entryRes = await assertMatchesLeanOracle<string, string | null>({
        name: "SafeExtract.safeEntryPath (compiled Lean)",
        oracle: (raw) => oracle.call("safeEntryPath", { raw }),
        impl: (raw) => {
          try {
            return safeEntryPath(raw);
          } catch {
            return null;
          }
        },
        cases: [
          "",
          "./",
          "bin/deno",
          "a/./b//c",
          "/etc/passwd",
          "../escape",
          "a/../../escape",
          "a\\b",
          "C:/windows/win.ini",
          "foo:bar",
          "ok\x00hidden",
        ],
        generator: (rng) => {
          const prefix = rng.bool(0.15) ? "/" : "";
          const len = rng.int(1, 5);
          const parts: string[] = [];
          for (let i = 0; i < len; i++) parts.push(segGen(rng));
          return prefix + parts.join("/");
        },
        shrink: shrink.string,
        count: 500,
        seed: 0x20260435,
      });
      assertEquals(entryRes.checked, 511);

      interface SymlinkCase {
        readonly linkPath: string;
        readonly target: string;
      }

      const linkRes = await assertMatchesLeanOracle<SymlinkCase, boolean>({
        name: "SafeExtract.symlinkStaysInside (compiled Lean)",
        oracle: (input) => oracle.call("symlinkStaysInside", input),
        impl: (input) => symlinkStaysInside(input.linkPath, input.target),
        cases: [
          { linkPath: "a", target: "../escape" },
          { linkPath: "dir/link", target: "../sibling" },
          { linkPath: "dir/link", target: "../../escape" },
          { linkPath: "a/b/c", target: "../../ok/file" },
          { linkPath: "a/b/c", target: "" },
          { linkPath: "a/b/c", target: "/etc/passwd" },
          { linkPath: "a/b/c", target: "C:foo" },
          { linkPath: "a/b/c", target: "a\\b" },
          { linkPath: "a/b/c", target: "ok\x00bad" },
        ],
        generator: gen.record({
          linkPath: gen.oneOf(["top", "a/link", "a/b/link", "a/b/c/link"]),
          target: (rng) => {
            if (rng.bool(0.1)) return "";
            const prefix = rng.pick(["", "", "", "/", "C:", "z:"]);
            const len = rng.int(1, 5);
            const segs: string[] = [];
            for (let i = 0; i < len; i++) {
              segs.push(rng.pick([".", "..", "sub", "file", "", "x\\y", "nul\x00"]));
            }
            return prefix + segs.join("/");
          },
        }),
        shrink: shrink.record<SymlinkCase>({ target: shrink.string }),
        count: 500,
        seed: 0x20260436,
      });
      assertEquals(linkRes.checked, 509);
    });
  },
});

Deno.test({
  name:
    "lean-security (compiled binary): ServerActionCsrf.verifyOrigin & sameOriginUpgrade match Lean oracle",
  ignore: !LEAN_AVAILABLE,
  fn: async () => {
    interface ActionOriginCase {
      readonly urlScheme: "http" | "https";
      readonly host?: string;
      readonly origin?: string;
      readonly referer?: string;
      readonly allowedOrigins: string[];
      readonly canonicalOrigin?: string;
      readonly trustForwardedHeaders: boolean;
      readonly forwardedProto?: string;
      readonly desktopAppOrigin?: string;
    }

    function tryParseUrl(raw?: string): URL | null {
      if (!raw) return null;
      try {
        return new URL(raw);
      } catch {
        return null;
      }
    }

    function partitionAllowedOrigins(input: ActionOriginCase) {
      const fullOrigins: string[] = [];
      const bareHosts: string[] = [];
      const customOrigins: string[] = [];
      if (input.desktopAppOrigin) customOrigins.push(input.desktopAppOrigin);
      const canonical = tryParseUrl(input.canonicalOrigin);
      if (canonical) fullOrigins.push(canonical.origin);
      for (const entry of input.allowedOrigins) {
        if (entry.startsWith("http://") || entry.startsWith("https://")) {
          fullOrigins.push(new URL(entry).origin);
        } else if (entry.includes("://")) {
          customOrigins.push(entry);
        } else {
          bareHosts.push(entry);
        }
      }
      return { fullOrigins, bareHosts, customOrigins, canonical };
    }

    function candidateFields(raw?: string) {
      const cand = tryParseUrl(raw);
      return cand
        ? {
          candidateOrigin: cand.origin,
          candidateHost: cand.host,
          candidateProtocol: cand.protocol,
        }
        : { candidateOrigin: null, candidateHost: null, candidateProtocol: null };
    }

    function normalizeForwardedProto(raw?: string): string | null {
      return raw ? raw.split(",")[0].trim().toLowerCase() : null;
    }

    function toVerifyOriginPayload(input: ActionOriginCase) {
      const { fullOrigins, bareHosts, customOrigins, canonical } = partitionAllowedOrigins(input);
      return {
        host: input.host ?? null,
        rawOrigin: input.origin ?? null,
        ...candidateFields(input.origin ?? input.referer),
        fullOrigins,
        bareHosts,
        customOrigins,
        canonicalProtocol: canonical ? canonical.protocol : null,
        requestIsHttps: input.urlScheme === "https",
        trustForwardedHeaders: input.trustForwardedHeaders,
        forwardedProto: normalizeForwardedProto(input.forwardedProto),
      };
    }

    await withCompiledOracle(async (oracle) => {
      const res = await assertMatchesLeanOracle<ActionOriginCase, boolean>({
        name: "ServerActionCsrf.verifyOrigin (compiled Lean)",
        oracle: (input) => oracle.call("verifyOrigin", toVerifyOriginPayload(input)),
        impl: (input) => {
          const headers = new Headers();
          if (input.host !== undefined) headers.set("host", input.host);
          if (input.origin !== undefined) headers.set("origin", input.origin);
          if (input.referer !== undefined) headers.set("referer", input.referer);
          if (input.forwardedProto !== undefined) {
            headers.set("x-forwarded-proto", input.forwardedProto);
          }
          const req = new Request(`${input.urlScheme}://app.example.com/_denext/action/abc`, {
            method: "POST",
            headers,
          });
          return verifyOrigin(req, {
            allowedOrigins: input.allowedOrigins,
            canonicalOrigin: input.canonicalOrigin,
            trustForwardedHeaders: input.trustForwardedHeaders,
            desktopAppOrigin: input.desktopAppOrigin,
          });
        },
        cases: [
          {
            urlScheme: "https",
            host: "app.example.com",
            origin: "http://app.example.com",
            allowedOrigins: [],
            canonicalOrigin: "https://app.example.com",
            trustForwardedHeaders: false,
          },
          {
            urlScheme: "http",
            host: "app.example.com",
            origin: "http://app.example.com",
            allowedOrigins: [],
            trustForwardedHeaders: true,
            forwardedProto: "https",
          },
          {
            urlScheme: "http",
            host: "app.example.com",
            origin: "myapp://app",
            allowedOrigins: [],
            trustForwardedHeaders: false,
            desktopAppOrigin: "myapp://app",
          },
          {
            urlScheme: "http",
            host: undefined,
            origin: "https://app.example.com",
            allowedOrigins: ["https://app.example.com"],
            trustForwardedHeaders: false,
          },
        ],
        generator: gen.record({
          urlScheme: gen.oneOf(["http", "https"] as const),
          host: gen.optional(gen.oneOf(["app.example.com", "localhost:3000", ""]), 0.15),
          origin: gen.optional(
            gen.oneOf([
              "https://app.example.com",
              "http://app.example.com",
              "https://partner.example.com",
              "http://localhost:3000",
              "myapp://app",
              "javascript:alert(1)",
              "null",
              "not-a-url",
            ]),
            0.25,
          ),
          referer: gen.optional(
            gen.oneOf([
              "https://app.example.com/form",
              "http://app.example.com/form",
              "https://evil.example/phish",
              "not-a-url",
            ]),
            0.4,
          ),
          allowedOrigins: gen.oneOf([
            [],
            ["https://partner.example.com"],
            ["partner.example.com"],
            ["https://app.example.com"],
          ]),
          canonicalOrigin: gen.optional(
            gen.oneOf(["https://app.example.com", "http://localhost:3000"]),
            0.5,
          ),
          trustForwardedHeaders: gen.bool(),
          forwardedProto: gen.optional(gen.oneOf(["https", "http", "https, http"]), 0.5),
          desktopAppOrigin: gen.optional(gen.oneOf(["myapp://app"]), 0.6),
        }),
        count: 500,
        seed: 0x20260437,
      });
      assertEquals(res.checked, 504);

      interface UpgradeCase {
        readonly origin?: string;
        readonly host?: string;
        readonly desktopAppOrigin?: string;
      }

      const upRes = await assertMatchesLeanOracle<UpgradeCase, boolean>({
        name: "ServerActionCsrf.sameOriginUpgrade (compiled Lean)",
        oracle: (input) => {
          let parsedHost: string | null = null;
          let parsedProtocol: string | null = null;
          if (input.origin) {
            try {
              const u = new URL(input.origin);
              parsedHost = u.host;
              parsedProtocol = u.protocol;
            } catch {
              // invalid
            }
          }
          return oracle.call("sameOriginUpgrade", {
            origin: input.origin ?? null,
            host: input.host ?? null,
            desktopAppOrigin: input.desktopAppOrigin ?? null,
            parsedHost,
            parsedProtocol,
          });
        },
        impl: (input) => {
          const headers = new Headers();
          if (input.origin !== undefined) headers.set("origin", input.origin);
          if (input.host !== undefined) headers.set("host", input.host);
          const req = new Request("http://app.example.com/_denext/live", { headers });
          return sameOriginUpgrade(req, input.desktopAppOrigin);
        },
        generator: gen.record({
          origin: gen.optional(
            gen.oneOf([
              "https://app.example.com",
              "http://app.example.com",
              "http://evil.example",
              "myapp://app",
              "ftp://app.example.com",
              "null",
              "bad",
            ]),
            0.2,
          ),
          host: gen.optional(gen.oneOf(["app.example.com", "localhost:3000", ""]), 0.2),
          desktopAppOrigin: gen.optional(gen.oneOf(["myapp://app"]), 0.6),
        }),
        count: 300,
        seed: 0x20260438,
      });
      assertEquals(upRes.checked, 300);
    });
  },
});

Deno.test({
  name: "lean-security (compiled binary): RoutePrecedence.compareSpecificity matches Lean oracle",
  ignore: !LEAN_AVAILABLE,
  fn: async () => {
    const kindGen = gen.oneOf<SegmentKind>([
      "static",
      "dynamic",
      "catchAll",
      "optionalCatchAll",
    ]);
    const toSegments = (kinds: SegmentKind[]): Segment[] =>
      kinds.map((kind, i) => ({ kind, value: `s${i}` }));

    interface PatternPair {
      readonly a: SegmentKind[];
      readonly b: SegmentKind[];
    }

    await withCompiledOracle(async (oracle) => {
      const res = await assertMatchesLeanOracle<PatternPair, number>({
        name: "RoutePrecedence.compareSpecificity (compiled Lean)",
        oracle: (input) => oracle.call("compareSpecificity", input),
        impl: (input) => compareSpecificity(toSegments(input.a), toSegments(input.b)),
        cases: [
          { a: [], b: [] },
          { a: ["static"], b: ["dynamic"] },
          { a: ["dynamic"], b: ["catchAll"] },
          { a: ["catchAll"], b: ["optionalCatchAll"] },
          { a: ["static", "dynamic"], b: ["static"] },
        ],
        generator: gen.record({
          a: gen.array(kindGen, 0, 5),
          b: gen.array(kindGen, 0, 5),
        }),
        shrink: shrink.record<PatternPair>({
          a: shrink.array(),
          b: shrink.array(),
        }),
        count: 500,
        seed: 0x20260439,
      });
      assertEquals(res.checked, 505);
    });
  },
});

Deno.test({
  name:
    "lean-security (compiled binary): RateLimitWindow stateful traces match inMemoryRateLimitStore",
  ignore: !LEAN_AVAILABLE,
  fn: async () => {
    interface RateAction {
      readonly kind: "get" | "increment" | "decrement" | "reset";
      readonly key: string;
      readonly now: number;
      readonly windowMs?: number;
    }

    type StepOut = { count: number; resetAt: number } | null;

    const MAX_KEYS = 4;
    const LOCKOUT_AT = 3;

    await withCompiledOracle(async (oracle) => {
      const res = await assertMatchesLeanStateMachine<RateAction, StepOut>({
        name: "RateLimitWindow.inMemoryRateLimitStore (compiled Lean stateful)",
        oracleTrace: (actions) =>
          oracle.call("rateLimitTrace", {
            maxKeys: MAX_KEYS,
            lockoutAt: LOCKOUT_AT,
            actions: actions.map((a) => ({
              kind: a.kind,
              key: a.key,
              now: a.now,
              ...(a.windowMs !== undefined ? { windowMs: a.windowMs } : {}),
            })),
          }),
        implTrace: async (actions) => {
          const origNow = Date.now;
          let fakeNow = 1_000;
          Date.now = () => fakeNow;
          try {
            const store = inMemoryRateLimitStore({ maxKeys: MAX_KEYS, lockoutAt: LOCKOUT_AT });
            const out: StepOut[] = [];
            for (const act of actions) {
              fakeNow = act.now;
              if (act.kind === "get") {
                const w = await store.get(act.key);
                out.push(w ? { count: w.count, resetAt: w.resetAt } : null);
              } else if (act.kind === "increment") {
                const w = await store.increment(act.key, act.windowMs ?? 100);
                out.push({ count: w.count, resetAt: w.resetAt });
              } else if (act.kind === "decrement") {
                await store.decrement?.(act.key);
                out.push(null);
              } else {
                await store.reset(act.key);
                out.push(null);
              }
            }
            return out;
          } finally {
            Date.now = origNow;
          }
        },
        cases: [
          // Lockout-protected eviction: saturate 4 keys to lockoutAt=3, then 5th key MUST be refused without evicting any locked key!
          [
            { kind: "increment", key: "k1", now: 1000, windowMs: 500 },
            { kind: "increment", key: "k1", now: 1010, windowMs: 500 },
            { kind: "increment", key: "k1", now: 1020, windowMs: 500 },
            { kind: "increment", key: "k2", now: 1030, windowMs: 500 },
            { kind: "increment", key: "k2", now: 1040, windowMs: 500 },
            { kind: "increment", key: "k2", now: 1050, windowMs: 500 },
            { kind: "increment", key: "k3", now: 1060, windowMs: 500 },
            { kind: "increment", key: "k3", now: 1070, windowMs: 500 },
            { kind: "increment", key: "k3", now: 1080, windowMs: 500 },
            { kind: "increment", key: "k4", now: 1090, windowMs: 500 },
            { kind: "increment", key: "k4", now: 1100, windowMs: 500 },
            { kind: "increment", key: "k4", now: 1110, windowMs: 500 },
            { kind: "increment", key: "k5", now: 1120, windowMs: 500 },
            { kind: "get", key: "k1", now: 1130 },
          ],
        ],
        actionGenerator: (rng, stepIndex) => {
          // Monotonically increasing timestamps with occasional jumps past window expiry.
          const now = 1_000 + stepIndex * rng.pick([10, 25, 60, 120]);
          const kind = rng.pick(
            ["increment", "increment", "increment", "get", "decrement", "reset"] as const,
          );
          const key = rng.pick(["k1", "k2", "k3", "k4", "k5", "k6"]);
          return kind === "increment"
            ? { kind, key, now, windowMs: rng.pick([50, 100, 250]) }
            : { kind, key, now };
        },
        minLength: 4,
        maxLength: 20,
        count: 150,
        seed: 0x20260440,
      });
      assertEquals(res.checked, 151);
    });
  },
});
