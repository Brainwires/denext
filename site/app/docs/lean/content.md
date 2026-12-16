---
title: Lean 4 verification
slug: lean
lead: Opt-in formal verification for critical Denext kernels with @denext/lean — zero-sorry and axiom auditing, typed worker or FFI bindings, and a differential oracle testing harness.
---

`@denext/lean` is an **opt-in** Denext plugin for formally verifying critical application kernels
with [Lean 4](https://lean-lang.org/). Normal Denext projects pay zero toolchain weight and zero
build overhead; projects that opt in get build-gated proof checking, zero-`sorry` / axiom auditing,
generated typed TypeScript bindings, and a differential testing oracle harness.

## When to use Lean in a Denext project

Formal verification pays off when rules are **high-stakes, reusable, and precisely stateable** —
and loses ROI on shifting UI or third-party glue:

- **Great fits:** authorization policies (RBAC/ABAC/tenant isolation), billing and payment state
  machines, deterministic `denext/mvu` / `defineLiveView` reducers, compliance and pricing
  calculators, and tool-call guardrails around AI agents.
- **Poor fits:** UI layouts, CSS, third-party API shims, or rapidly changing business copy.

## Setup

Install the Lean 4 toolchain (`elan` / `lake`), add `@denext/lean`, and scaffold a starter kernel:

```sh
denext plugin add @denext/lean
denext lean init --template rbac
# or:
denext lean init --template state-machine
```

Enable the plugin in `denext.config.ts`:

```ts
import { lean } from "@denext/lean";

export default {
  plugins: [
    lean({
      dir: "lean",
      mode: "worker", // "worker" (default, subprocess JSON-RPC) | "ffi" | "oracle"
      strict: true,
      attestation: true, // emits lean-attestation.json at build time
    }),
  ],
};
```

## Avoiding model-to-TypeScript drift

Never maintain a Lean proof alongside a hand-written TypeScript copy and hope they stay in sync.
`@denext/lean` supports two zero-drift workflows:

### 1. Execute the verified Lean artifact directly

Annotate exported definitions in Lean:

```lean
-- @denext.export name="authorize" input=json output=json inputType="{ role: 'guest' | 'member' | 'admin'; action: string; isOwner: boolean }" outputType="{ allow: boolean; reason?: string }"
@[export denext_authorize]
def authorize (input : String) : String := ...
```

`denext dev` (on `.lean` edits) and `denext build` run `lake build`, audit every kernel and
`theorem` with Lean's `#print axioms`, reject any `sorry`, `admit`, `@[implemented_by]`,
`@[extern]`, or untrusted axiom, and emit `.denext/lean.ts` + `.denext/lean-manifest.json`.

- **`mode: "worker"` (default):** spawns the compiled Lean executable once and speaks
  newline-delimited JSON-RPC over stdin/stdout (process-isolated, no `--allow-ffi` required).
- **`mode: "ffi"`:** generates `.denext/lean/bridge.c` and loads the compiled shared library
  in-process via `Deno.dlopen` for low-latency server or desktop calls.

Plug verified kernels directly into Denext's API and MVU primitives:

```ts
import { authorize } from "./.denext/lean.ts";
import { createVerifiedGuard } from "@denext/lean/runtime";

const requireAuthorized = createVerifiedGuard(authorize);
```

### 2. Differential oracle testing (`@denext/lean/oracle`)

When an implementation must stay in TypeScript (for example, wrapping `Request`/`Headers` or Node
APIs), compare it against your verified Lean spec across explicit edge cases and deterministic
seeded fuzz inputs:

```ts
import { assertMatchesLeanOracle, gen } from "@denext/lean/oracle";

await assertMatchesLeanOracle({
  name: "origin-guard",
  oracle: verifiedSpec,
  impl: liveTypeScriptImpl,
  generator: gen.record({
    hostAllowed: gen.bool(),
    method: gen.oneOf(["GET", "POST", "DELETE"]),
  }),
  count: 300,
  seed: 42,
});
```

## CLI reference

```sh
denext lean init [--dir lean] [--template rbac|state-machine]
denext lean check [--strict] [--static]
denext lean build [--static]
denext lean status
```

## Core Denext security specifications

Denext itself maintains narrow Lean 4 specifications under `specs/lean/` for its highest-stakes
security boundaries — egress `x-middleware-*` and stale `fetch()` framing-header stripping
(`ResponseHeaders.lean`), loopback / `Origin: null` origin guards (`OriginGuard.lean`), and
server/client module-graph isolation (`BundleBoundary.lean`) — verified in CI via differential
oracle tests in `tests/lean-security-oracle.test.ts`.

## Trusted Computing Base (TCB)

Lean proves mathematical properties of your Lean kernel definitions under Lean's standard axiom set
(`[propext, Classical.choice, Quot.sound]`). Boundary serialization (JSON/FFI), HTTP input
validation (`defineApi` / Standard Schema), database drivers, and the OS/Deno runtime remain outside
Lean's kernel. Validate untrusted inputs at the API boundary before passing them into verified
kernels.
