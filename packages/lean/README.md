# `@denext/lean`

Opt-in formal verification for Denext applications using **Lean 4**.

Use `@denext/lean` for small, high-stakes, precisely stateable kernels — authorization policies,
billing/payment state machines, `denext/mvu` / `defineLiveView` reducers, and agent tool-call
guardrails — without paying a formal-methods tax on the rest of your TypeScript codebase.

## Quick start

```sh
denext lean init --template rbac
```

Register the plugin in `denext.config.ts`:

```ts
import { lean } from "@denext/lean";

export default {
  plugins: [
    lean({
      dir: "lean",
      mode: "worker", // "worker" (subprocess JSON-RPC, no --allow-ffi) | "ffi" | "oracle"
      strict: true,
    }),
  ],
};
```

Verify proofs and generate typed bindings:

```sh
denext lean check --strict
denext lean build
```

Then import your verified kernels with full TypeScript types from `.denext/lean.ts`:

```ts
import { authorize } from "./.denext/lean.ts";
import { createVerifiedGuard } from "@denext/lean/runtime";

const guard = createVerifiedGuard(authorize);
```

## What `@denext/lean` checks

- Runs `lake build` and Lean's `#print axioms` on every exported kernel and `theorem`/`lemma`.
- Rejects `sorry`, `admit`, `sorryAx`, `@[implemented_by]`, `@[extern]`, `Lean.ofReduceBool`,
  `Lean.trustCompiler`, and custom axioms outside `[propext, Classical.choice, Quot.sound]`
  (unless explicitly allowlisted via `allowAxioms`).
- Emits `.denext/lean-manifest.json` (source SHA-256 + audited theorems) and `.denext/lean.ts`.
- Provides `@denext/lean/oracle` (`assertMatchesLeanOracle` + seeded generators) for differential
  testing of TypeScript code against a formally verified Lean specification.

## Trusted Computing Base (TCB)

Lean proofs establish mathematical invariants over your Lean kernel definitions. JSON/FFI boundary
marshaling, Standard Schema validation at your HTTP/API boundary, database drivers, and OS/runtime
execution remain outside the Lean kernel — keep validating untrusted inputs with `defineApi` /
`defineAction` before calling into verified kernels.
