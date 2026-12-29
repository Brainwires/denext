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
import {
  DEFAULT_LEAN_HOST,
  FORBIDDEN_LEAN_AXIOMS,
  STANDARD_LEAN_AXIOMS,
  verifyLeanProject,
} from "../packages/lean/verify.ts";
import { cloneForwardHeaders } from "../src/server/response-headers.ts";
import { uiOriginAllowed } from "../packages/ui/security.ts";
import { safeEntryPath, symlinkStaysInside } from "../src/build/safe-extract.ts";
import { sameOriginUpgrade, verifyOrigin } from "../src/server/origin-check.ts";
import { compareSpecificity, type Segment, type SegmentKind } from "../src/router/segments.ts";
import { inMemoryRateLimitStore } from "../src/server/rate-limit-store.ts";
import {
  applyBlockDelta,
  createBlockDelta,
  DeltaPatchError,
  generateEd25519KeyPair,
  signDeltaPatch,
  verifyDeltaPatchSignature,
} from "@denext/desktop/updater-delta";
import {
  BINARY_FRAME_TYPES,
  type BinaryFrameMeta,
  type BinaryFrameType,
  Channel,
  createInProcessBinaryTransportPair,
  decodeBinaryFrame,
  encodeBinaryFrame,
} from "@denext/desktop/binary-channel";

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
      "DenextSecurity.DeltaUpdater.truncated_header_rejected",
      "DenextSecurity.DeltaUpdater.invalid_magic_rejected",
      "DenextSecurity.DeltaUpdater.unsupported_version_rejected",
      "DenextSecurity.DeltaUpdater.validate_header_guarantees_bounds",
      "DenextSecurity.DeltaUpdater.copy_step_in_bounds",
      "DenextSecurity.DeltaUpdater.insert_step_in_bounds",
      "DenextSecurity.DeltaUpdater.execute_delta_stream_exact_target_length",
      "DenextSecurity.DeltaUpdater.rollback_idempotent",
      "DenextSecurity.DeltaUpdater.invalid_signature_never_applies",
      "DenextSecurity.DeltaUpdater.base_hash_mismatch_never_applies",
      "DenextSecurity.DeltaUpdater.target_hash_mismatch_never_applies",
      "DenextSecurity.DeltaUpdater.any_error_rolls_back_to_base",
      "DenextSecurity.DeltaUpdater.applied_implies_verified",
      "DenextSecurity.DeltaUpdater.apply_atomic_preserves_invariant",
      "DenextSecurity.BinaryChannel.truncated_header_rejected",
      "DenextSecurity.BinaryChannel.invalid_magic_rejected",
      "DenextSecurity.BinaryChannel.unsupported_version_rejected",
      "DenextSecurity.BinaryChannel.unknown_type_rejected",
      "DenextSecurity.BinaryChannel.oversized_meta_rejected",
      "DenextSecurity.BinaryChannel.oversized_payload_rejected",
      "DenextSecurity.BinaryChannel.truncated_body_rejected",
      "DenextSecurity.BinaryChannel.decoded_frame_respects_bounds",
      "DenextSecurity.BinaryChannel.frame_round_trip",
      "DenextSecurity.BinaryChannel.encode_decode_round_trip",
      "DenextSecurity.BinaryChannel.ungranted_capability_always_rejected",
      "DenextSecurity.BinaryChannel.empty_grants_always_rejected",
      "DenextSecurity.BinaryChannel.unknown_channel_always_rejected",
      "DenextSecurity.BinaryChannel.closed_channel_always_rejected",
      "DenextSecurity.BinaryChannel.aborted_channel_always_rejected",
      "DenextSecurity.BinaryChannel.cross_window_spoof_rejected",
      "DenextSecurity.BinaryChannel.channel_id_mismatch_rejected",
      "DenextSecurity.BinaryChannel.data_send_zero_credits_rejected",
      "DenextSecurity.BinaryChannel.data_send_non_monotonic_seq_rejected",
      "DenextSecurity.BinaryChannel.authorized_send_implies_grant_and_open",
    ]
  ) {
    assert(theoremNames.includes(expected), `missing theorem: ${expected}`);
  }

  if (LEAN_AVAILABLE) {
    const allowed = new Set(STANDARD_LEAN_AXIOMS);
    const forbidden = new Set(FORBIDDEN_LEAN_AXIOMS);
    for (const thm of report.theorems) {
      assert(
        Array.isArray(thm.axioms),
        `theorem ${thm.qualifiedName} missing #print axioms audit`,
      );
      for (const ax of thm.axioms!) {
        assert(!forbidden.has(ax), `theorem ${thm.qualifiedName} uses forbidden axiom ${ax}`);
        assert(allowed.has(ax), `theorem ${thm.qualifiedName} uses non-standard axiom ${ax}`);
      }
    }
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
      "validateDeltaHeaderSpec",
      "executeDeltaStreamSpec",
      "decodeBinaryFrameSpec",
      "authorizeChannelSendSpec",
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

interface DeltaApplyCase {
  readonly base: number[];
  readonly delta: number[];
  readonly maxTargetBytes?: number;
  readonly maxOperations?: number;
}

const toNumArr = (u: Uint8Array): number[] => Array.from(u);

function mutateDeltaCase(
  base: Uint8Array,
  patch: Uint8Array,
  targetLen: number,
  mode: number,
  nextByte: () => number,
): DeltaApplyCase {
  if (mode === 0 || mode === 1) {
    return { base: toNumArr(base), delta: toNumArr(patch) };
  }
  if (mode === 2) {
    const cut = nextByte() % patch.length;
    return { base: toNumArr(base), delta: toNumArr(patch.subarray(0, cut)) };
  }
  if (mode === 3) {
    const mutated = new Uint8Array(patch);
    const pos = nextByte() % mutated.length;
    mutated[pos] ^= 1 << (nextByte() & 7);
    return { base: toNumArr(base), delta: toNumArr(mutated) };
  }
  if (mode === 4) {
    const mutatedBase = new Uint8Array(base);
    if (mutatedBase.length > 0) mutatedBase[nextByte() % mutatedBase.length] ^= 0x01;
    return { base: toNumArr(mutatedBase), delta: toNumArr(patch) };
  }
  return {
    base: toNumArr(base),
    delta: toNumArr(patch),
    maxTargetBytes: Math.max(0, targetLen - 1),
  };
}

async function generateFuzzedDeltaCases(count: number): Promise<DeltaApplyCase[]> {
  const cases: DeltaApplyCase[] = [];
  let seed = 0x20260501;
  const nextByte = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 16) & 0xff;
  };
  const randBytes = (len: number): Uint8Array => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i++) out[i] = nextByte();
    return out;
  };
  for (let i = 0; i < count; i++) {
    const baseLen = nextByte() % 80;
    const base = randBytes(baseLen);
    const targetLen = nextByte() % 80;
    const target = new Uint8Array(targetLen);
    for (let j = 0; j < targetLen; j++) {
      target[j] = j < baseLen && (nextByte() & 3) !== 0 ? base[j] : nextByte();
    }
    const patch = await createBlockDelta(base, target, { blockSize: 16 });
    cases.push(mutateDeltaCase(base, patch, targetLen, i % 6, nextByte));
  }
  return cases;
}

Deno.test({
  name:
    "lean-security (compiled binary): DeltaUpdater.applyBlockDelta & atomic rollback match Lean oracle",
  ignore: !LEAN_AVAILABLE,
  fn: async () => {
    type DeltaResult =
      | { readonly ok: true; readonly output: number[] }
      | { readonly ok: false; readonly code: string };

    async function buildMutatedCases(): Promise<DeltaApplyCase[]> {
      const baseA = new Uint8Array(96);
      for (let i = 0; i < baseA.length; i++) baseA[i] = (i * 17 + 3) & 0xff;
      const targetA = new Uint8Array(baseA);
      targetA[20] ^= 0x5a;
      targetA[55] ^= 0xa5;
      const validPatch = await createBlockDelta(baseA, targetA, { blockSize: 16 });

      const mutate = (fn: (b: Uint8Array) => Uint8Array): DeltaApplyCase => ({
        base: toNumArr(baseA),
        delta: toNumArr(fn(new Uint8Array(validPatch))),
      });

      return [
        // 1. Valid patch
        { base: toNumArr(baseA), delta: toNumArr(validPatch) },
        // 2. Empty target patch
        {
          base: toNumArr(baseA),
          delta: toNumArr(await createBlockDelta(baseA, new Uint8Array(0), { blockSize: 16 })),
        },
        // 3. Identical buffer single COPY patch
        {
          base: toNumArr(baseA),
          delta: toNumArr(await createBlockDelta(baseA, new Uint8Array(baseA), { blockSize: 16 })),
        },
        // 4. Truncated header (< 85 bytes)
        mutate((b) => b.subarray(0, 40)),
        // 5. Invalid magic
        mutate((b) => {
          b[0] = 0x58;
          return b;
        }),
        // 6. Unsupported version
        mutate((b) => {
          b[5] = 2;
          return b;
        }),
        // 7. Non-zero flags
        mutate((b) => {
          b[7] = 1;
          return b;
        }),
        // 8. Block size below MIN_BLOCK_SIZE
        mutate((b) => {
          new DataView(b.buffer).setUint32(8, 8, false);
          return b;
        }),
        // 9. Target size exceeds maxTargetBytes
        { base: toNumArr(baseA), delta: toNumArr(validPatch), maxTargetBytes: 32 },
        // 10. Base hash mismatch (corrupted base)
        {
          base: toNumArr(baseA.map((x, idx) => (idx === 0 ? x ^ 1 : x))),
          delta: toNumArr(validPatch),
        },
        // 11. Target hash mismatch (flip byte in header targetSha256)
        mutate((b) => {
          b[60] ^= 0xff;
          return b;
        }),
        // 12. Trailing byte after OP_END
        mutate((b) => {
          const out = new Uint8Array(b.length + 1);
          out.set(b, 0);
          out[b.length] = 0x99;
          return out;
        }),
        // 13. Missing OP_END
        mutate((b) => b.subarray(0, b.length - 1)),
        // 14. Out-of-bounds COPY (srcOffset past base.length)
        mutate((b) => {
          const out = new Uint8Array(84 + 4);
          out.set(b.subarray(0, 84), 0);
          out[84] = 0x01; // OP_COPY
          out[85] = 120; // srcOffset = 120 > 96
          out[86] = 4; // len = 4
          out[87] = 0x00; // OP_END
          return out;
        }),
        // 15. Out-of-bounds INSERT (len past remaining delta bytes)
        mutate((b) => {
          const out = new Uint8Array(84 + 4);
          out.set(b.subarray(0, 84), 0);
          out[84] = 0x02; // OP_INSERT
          out[85] = 50; // len = 50 > 1 remaining byte
          out[86] = 0xaa;
          out[87] = 0x00;
          return out;
        }),
        // 16. Zero-length COPY rejected
        mutate((b) => {
          const out = new Uint8Array(84 + 4);
          out.set(b.subarray(0, 84), 0);
          out[84] = 0x01;
          out[85] = 0;
          out[86] = 0;
          out[87] = 0x00;
          return out;
        }),
        // 17. Non-canonical varint rejected
        mutate((b) => {
          const out = new Uint8Array(84 + 5);
          out.set(b.subarray(0, 84), 0);
          out[84] = 0x02;
          out[85] = 0x80; // continuation with trailing 0x00
          out[86] = 0x00;
          out[87] = 0x00;
          out[88] = 0x00;
          return out;
        }),
        // 18. Operation count cap exceeded
        { base: toNumArr(baseA), delta: toNumArr(validPatch), maxOperations: 0 },
      ];
    }

    const explicitCases = await buildMutatedCases();
    const generatedCases = await generateFuzzedDeltaCases(60);

    await withCompiledOracle(async (oracle) => {
      const res = await assertMatchesLeanOracle<DeltaApplyCase, DeltaResult>({
        name: "DeltaUpdater.applyBlockDelta (compiled Lean)",
        oracle: (input) =>
          oracle.call("deltaApplyBlock", {
            base: input.base,
            delta: input.delta,
            ...(input.maxTargetBytes !== undefined ? { maxTargetBytes: input.maxTargetBytes } : {}),
            ...(input.maxOperations !== undefined ? { maxOperations: input.maxOperations } : {}),
          }),
        impl: async (input): Promise<DeltaResult> => {
          try {
            const out = await applyBlockDelta(
              new Uint8Array(input.base),
              new Uint8Array(input.delta),
              {
                ...(input.maxTargetBytes !== undefined
                  ? { maxTargetBytes: input.maxTargetBytes }
                  : {}),
                ...(input.maxOperations !== undefined
                  ? { maxOperations: input.maxOperations }
                  : {}),
              },
            );
            return { ok: true, output: Array.from(out) };
          } catch (err) {
            if (err instanceof DeltaPatchError) {
              return { ok: false, code: err.code };
            }
            throw err;
          }
        },
        cases: [...explicitCases, ...generatedCases],
        count: 0,
      });
      assertEquals(res.checked, explicitCases.length + generatedCases.length);

      // Atomic apply + signature verification + rollback state-machine differential check.
      const baseBytes = new TextEncoder().encode("denext-desktop-base-image-v5.0.0-payload");
      const targetBytes = new TextEncoder().encode("denext-desktop-target-image-v5.1.0-payload!!");
      const patchBytes = await createBlockDelta(baseBytes, targetBytes, { blockSize: 16 });
      const badTargetPatch = new Uint8Array(patchBytes);
      badTargetPatch[60] ^= 0xff;
      const badBasePatch = new Uint8Array(patchBytes);
      badBasePatch[25] ^= 0xff;

      const { privateKey, publicKey } = await generateEd25519KeyPair();
      const shaHex = async (b: Uint8Array): Promise<string> => {
        const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource));
        return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
      };
      const signedEntry = await signDeltaPatch(
        {
          fromVersion: "5.0.0",
          url: "https://updates.example/patch.dnxd",
          sha256: await shaHex(patchBytes),
          size: patchBytes.length,
          baseSha256: await shaHex(baseBytes),
          targetSha256: await shaHex(targetBytes),
        },
        privateKey,
        "5.1.0",
      );
      const forgedEntry = {
        ...signedEntry,
        signature: signedEntry.signature.slice(0, -4) + "AAAA",
      };

      const validSigOk = await verifyDeltaPatchSignature(signedEntry, publicKey, "5.1.0");
      const forgedSigOk = await verifyDeltaPatchSignature(forgedEntry, publicKey, "5.1.0");
      assertEquals(validSigOk, true);
      assertEquals(forgedSigOk, false);

      type AtomicOut = {
        readonly ok: boolean;
        readonly code?: string;
        readonly phase: string;
        readonly activeBytes: number[];
      };

      const leanTrace = await oracle.call<unknown, AtomicOut[]>("deltaAtomicTrace", {
        base: toNumArr(baseBytes),
        steps: [
          { kind: "apply", sigValid: forgedSigOk, delta: toNumArr(patchBytes) },
          { kind: "apply", sigValid: validSigOk, delta: toNumArr(badBasePatch) },
          { kind: "apply", sigValid: validSigOk, delta: toNumArr(badTargetPatch) },
          { kind: "apply", sigValid: validSigOk, delta: toNumArr(patchBytes) },
          { kind: "rollback" },
          { kind: "rollback" },
        ],
      });

      assertEquals(leanTrace.length, 6);
      // 1. Invalid signature -> fails closed to base
      assertEquals(leanTrace[0], {
        ok: false,
        code: "signature",
        phase: "base",
        activeBytes: toNumArr(baseBytes),
      });
      // 2. Base hash mismatch -> fails closed to base
      assertEquals(leanTrace[1], {
        ok: false,
        code: "base_mismatch",
        phase: "base",
        activeBytes: toNumArr(baseBytes),
      });
      // 3. Target hash mismatch -> fails closed to base
      assertEquals(leanTrace[2], {
        ok: false,
        code: "target_mismatch",
        phase: "base",
        activeBytes: toNumArr(baseBytes),
      });
      // 4. Valid signed patch -> transitions to applied with exact target bytes matching TS applyBlockDelta
      const tsApplied = await applyBlockDelta(baseBytes, patchBytes);
      assertEquals(leanTrace[3], {
        ok: true,
        phase: "applied",
        activeBytes: toNumArr(tsApplied),
      });
      // 5-6. Rollback restores base and is idempotent
      assertEquals(leanTrace[4], {
        ok: true,
        phase: "base",
        activeBytes: toNumArr(baseBytes),
      });
      assertEquals(leanTrace[5], leanTrace[4]);
    });
  },
});

Deno.test({
  name:
    "lean-security (compiled binary): BinaryChannel DXBF framing & capability guard match Lean oracle",
  ignore: !LEAN_AVAILABLE,
  fn: async () => {
    const textEncoder = new TextEncoder();
    const textDecoder = new TextDecoder();

    interface EncodeCase {
      readonly frameType: BinaryFrameType;
      readonly flags: number;
      readonly channelId: number;
      readonly seq: number;
      readonly meta?: BinaryFrameMeta;
      readonly payload: number[];
    }

    type EncodeOut = { readonly ok: true; readonly wire: number[] } | { readonly ok: false };

    const metaGen = gen.optional(
      gen.oneOf<BinaryFrameMeta>([
        { cap: "fs", method: "read" },
        { code: "remote_error", message: "boom" },
        { topic: "stream", index: 1 },
      ]),
      0.45,
    );

    await withCompiledOracle(async (oracle) => {
      // 1. Byte-for-byte wire encoding equivalence between TS encodeBinaryFrame and Lean encodeBinaryFrameSpec
      const encRes = await assertMatchesLeanOracle<EncodeCase, EncodeOut>({
        name: "BinaryChannel.encodeBinaryFrame (compiled Lean)",
        oracle: async (input): Promise<EncodeOut> => {
          const metaBytes = input.meta !== undefined
            ? Array.from(textEncoder.encode(JSON.stringify(input.meta)))
            : [];
          const out = await oracle.call<unknown, { ok: boolean; wire?: number[] }>(
            "binaryFrameEncode",
            {
              frameType: input.frameType,
              flags: input.flags,
              channelId: input.channelId,
              seq: input.seq,
              metaBytes,
              payload: input.payload,
            },
          );
          return out.ok ? { ok: true, wire: out.wire! } : { ok: false };
        },
        impl: (input): EncodeOut => {
          try {
            const wire = encodeBinaryFrame({
              type: input.frameType,
              flags: input.flags,
              channelId: input.channelId,
              seq: input.seq,
              ...(input.meta !== undefined ? { meta: input.meta } : {}),
              payload: new Uint8Array(input.payload),
            });
            return { ok: true, wire: Array.from(wire) };
          } catch {
            return { ok: false };
          }
        },
        cases: [
          { frameType: "DATA", flags: 0, channelId: 1, seq: 1, payload: [1, 2, 3, 4] },
          {
            frameType: "RPC_REQ",
            flags: 0x0002,
            channelId: 0,
            seq: 42,
            meta: { cap: "fs", method: "stat" },
            payload: [9, 8, 7],
          },
          { frameType: "END", flags: 0x0001, channelId: 7, seq: 99, payload: [] },
          { frameType: "ACK", flags: 0, channelId: 0xffff_ffff, seq: 0xffff_ffff, payload: [] },
          // Out-of-range fields rejected identically by both TS and Lean
          { frameType: "DATA", flags: 0x1_0000, channelId: 1, seq: 1, payload: [] },
          { frameType: "DATA", flags: 0, channelId: 0x1_0000_0000, seq: 1, payload: [] },
          { frameType: "DATA", flags: 0, channelId: 1, seq: 0x1_0000_0000, payload: [] },
        ],
        generator: gen.record({
          frameType: gen.oneOf([...BINARY_FRAME_TYPES]),
          flags: gen.oneOf([0, 1, 2, 3, 0xfffe, 0xffff, 0x10000]),
          channelId: gen.oneOf([0, 1, 7, 4096, 0xffff_ffff, 0x1_0000_0000]),
          seq: gen.oneOf([0, 1, 2, 1024, 0xffff_ffff, 0x1_0000_0000]),
          meta: metaGen,
          payload: gen.array((rng) => rng.int(0, 255), 0, 24),
        }),
        count: 300,
        seed: 0x20260502,
      });
      assertEquals(encRes.checked, 307);

      // 2. Wire decoding + malformed/truncated/oversized rejection equivalence between TS decodeBinaryFrame & Lean
      type DecodeOut =
        | {
          readonly ok: true;
          readonly version: number;
          readonly frameType: BinaryFrameType;
          readonly flags: number;
          readonly channelId: number;
          readonly seq: number;
          readonly meta?: BinaryFrameMeta;
          readonly payload: number[];
        }
        | { readonly ok: false };

      const validSample = encodeBinaryFrame({
        type: "DATA",
        channelId: 5,
        seq: 11,
        meta: { cap: "audio" },
        payload: new Uint8Array([10, 20, 30, 40]),
      });

      const malformedFrames: number[][] = [
        [],
        Array.from(validSample.subarray(0, 12)), // truncated header
        Array.from(validSample.subarray(0, 23)), // 1 byte short of header
        Array.from(validSample.subarray(0, validSample.length - 1)), // truncated body
        (() => {
          const b = new Uint8Array(validSample);
          b[0] = 0x00; // bad magic
          return Array.from(b);
        })(),
        (() => {
          const b = new Uint8Array(validSample);
          b[4] = 2; // unsupported version
          return Array.from(b);
        })(),
        (() => {
          const b = new Uint8Array(validSample);
          b[5] = 0x7f; // unknown type
          return Array.from(b);
        })(),
        (() => {
          const b = new Uint8Array(validSample);
          new DataView(b.buffer).setUint32(16, 256 * 1024 + 1, false); // oversized meta
          return Array.from(b);
        })(),
      ];

      const decRes = await assertMatchesLeanOracle<number[], DecodeOut>({
        name: "BinaryChannel.decodeBinaryFrame (compiled Lean)",
        oracle: async (bytes): Promise<DecodeOut> => {
          const out = await oracle.call<
            unknown,
            {
              ok: boolean;
              frame?: {
                version: number;
                frameType: BinaryFrameType;
                flags: number;
                channelId: number;
                seq: number;
                metaBytes: number[];
                payload: number[];
              };
            }
          >("binaryFrameDecode", { maxPayloadBytes: 0xffff_ffff, bytes });
          if (!out.ok || !out.frame) return { ok: false };
          let meta: BinaryFrameMeta | undefined;
          if (out.frame.metaBytes.length > 0) {
            try {
              const parsed = JSON.parse(textDecoder.decode(new Uint8Array(out.frame.metaBytes)));
              if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                return { ok: false };
              }
              meta = parsed as BinaryFrameMeta;
            } catch {
              return { ok: false };
            }
          }
          return {
            ok: true,
            version: out.frame.version,
            frameType: out.frame.frameType,
            flags: out.frame.flags,
            channelId: out.frame.channelId,
            seq: out.frame.seq,
            ...(meta !== undefined ? { meta } : {}),
            payload: out.frame.payload,
          };
        },
        impl: (bytes): DecodeOut => {
          try {
            const f = decodeBinaryFrame(new Uint8Array(bytes));
            return {
              ok: true,
              version: f.version,
              frameType: f.type,
              flags: f.flags,
              channelId: f.channelId,
              seq: f.seq,
              ...(f.meta !== undefined ? { meta: f.meta } : {}),
              payload: Array.from(f.payload),
            };
          } catch {
            return { ok: false };
          }
        },
        cases: [Array.from(validSample), ...malformedFrames],
        generator: (rng) => {
          const base = encodeBinaryFrame({
            type: rng.pick([...BINARY_FRAME_TYPES]),
            flags: rng.pick([0, 2, 4, 0x0010]),
            channelId: rng.int(0, 100),
            seq: rng.int(0, 1000),
            ...(rng.bool(0.5) ? { meta: { cap: rng.pick(["fs", "audio", "gpu"]) } } : {}),
            payload: new Uint8Array(
              Array.from({ length: rng.int(0, 20) }, () => rng.int(0, 255)),
            ),
          });
          const mode = rng.int(0, 5);
          if (mode <= 2) return Array.from(base);
          if (mode === 3) return Array.from(base.subarray(0, rng.int(0, base.length - 1)));
          const mutated = new Uint8Array(base);
          mutated[rng.int(0, 23)] ^= 0xff;
          return Array.from(mutated);
        },
        count: 300,
        seed: 0x20260503,
      });
      assertEquals(decRes.checked, 309);

      // 3. Channel capability authorization & backpressure/lifecycle guard differential check
      interface CapAuthCase {
        readonly grants: Array<{ readonly windowId: string; readonly capability: string }>;
        readonly callerWindow: string;
        readonly ownerWindow: string;
        readonly requiredCap: string;
        readonly channelId: number;
        readonly frameChannelId: number;
        readonly isOpen: boolean;
        readonly isAborted: boolean;
        readonly sendCredits: number;
        readonly lastSeq: number;
        readonly seq: number;
      }

      const authRes = await assertMatchesLeanOracle<CapAuthCase, boolean>({
        name: "BinaryChannel.authorizeChannelSend (compiled Lean)",
        oracle: async (c) => {
          const out = await oracle.call<unknown, { ok: boolean }>(
            "binaryChannelAuthorizeSend",
            {
              grants: c.grants,
              endpoint: {
                channelId: c.channelId,
                ownerWindow: c.ownerWindow,
                requiredCap: c.requiredCap,
                isOpen: c.isOpen,
                isAborted: c.isAborted,
                sendCredits: c.sendCredits,
                lastSeq: c.lastSeq,
              },
              maxPayloadBytes: 1024,
              callerWindow: c.callerWindow,
              frame: {
                version: 1,
                frameType: "DATA",
                flags: 0,
                channelId: c.frameChannelId,
                seq: c.seq,
                metaBytes: [],
                payload: [1, 2, 3],
              },
            },
          );
          return out.ok;
        },
        impl: async (c) => {
          // Cross-check against live Channel credit/open/abort enforcement + capability policy gate.
          const allowed = (win: string, cap: string) =>
            cap.length > 0 && c.grants.some((g) => g.windowId === win && g.capability === cap);
          if (
            c.frameChannelId !== c.channelId ||
            c.callerWindow !== c.ownerWindow ||
            !allowed(c.callerWindow, c.requiredCap) ||
            c.seq <= c.lastSeq
          ) {
            return false;
          }
          const [left, right] = createInProcessBinaryTransportPair();
          const ch = new Channel<Uint8Array>(left, {
            id: c.channelId,
            highWaterMark: Math.max(1, c.sendCredits),
          });
          try {
            if (c.isAborted) ch.abort(new Error("aborted"));
            else if (!c.isOpen) await ch.close();
            if (c.sendCredits === 0) return false;
            if (ch.closed || ch.aborted) return false;
            await ch.send(new Uint8Array([1, 2, 3]));
            return true;
          } catch {
            return false;
          } finally {
            left.close?.();
            right.close?.();
          }
        },
        cases: [
          // Ungranted capability fails closed
          {
            grants: [],
            callerWindow: "main",
            ownerWindow: "main",
            requiredCap: "fs",
            channelId: 1,
            frameChannelId: 1,
            isOpen: true,
            isAborted: false,
            sendCredits: 4,
            lastSeq: 0,
            seq: 1,
          },
          // Cross-window spoof fails closed even if caller has capability
          {
            grants: [{ windowId: "popup", capability: "fs" }],
            callerWindow: "popup",
            ownerWindow: "main",
            requiredCap: "fs",
            channelId: 1,
            frameChannelId: 1,
            isOpen: true,
            isAborted: false,
            sendCredits: 4,
            lastSeq: 0,
            seq: 1,
          },
          // Valid authorized send succeeds
          {
            grants: [{ windowId: "main", capability: "fs" }],
            callerWindow: "main",
            ownerWindow: "main",
            requiredCap: "fs",
            channelId: 1,
            frameChannelId: 1,
            isOpen: true,
            isAborted: false,
            sendCredits: 4,
            lastSeq: 0,
            seq: 1,
          },
        ],
        generator: gen.record({
          grants: gen.oneOf([
            [],
            [{ windowId: "main", capability: "fs" }],
            [{ windowId: "main", capability: "audio" }],
            [{ windowId: "popup", capability: "fs" }],
            [
              { windowId: "main", capability: "fs" },
              { windowId: "popup", capability: "audio" },
            ],
          ]),
          callerWindow: gen.oneOf(["main", "popup", "untrusted"]),
          ownerWindow: gen.oneOf(["main", "popup"]),
          requiredCap: gen.oneOf(["fs", "audio", "gpu", ""]),
          channelId: gen.oneOf([1, 2]),
          frameChannelId: gen.oneOf([1, 2, 99]),
          isOpen: gen.bool(0.8),
          isAborted: gen.bool(0.2),
          sendCredits: gen.oneOf([0, 1, 4]),
          lastSeq: gen.oneOf([0, 5]),
          seq: gen.oneOf([0, 1, 5, 6]),
        }),
        count: 250,
        seed: 0x20260504,
      });
      assertEquals(authRes.checked, 253);
    });
  },
});
