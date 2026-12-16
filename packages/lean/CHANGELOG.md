# Changelog

## 0.1.0

- Initial release of `@denext/lean`:
  - `lean()` Denext plugin with `addPrepareStep` live watch, strict `denext build` gating, and
    optional `lean-attestation.json` emission.
  - Static source hygiene scanner + `lake build` + `#print axioms` verification rejecting `sorry`,
    `admit`, `@[implemented_by]`, `@[extern]`, and non-standard axioms.
  - Zero-drift typed binding codegen (`.denext/lean.ts`, `.denext/lean-manifest.json`, and
    `.denext/lean/bridge.c` for FFI mode).
  - Persistent JSON-lines subprocess worker (`createLeanWorkerKernel`), native Deno FFI loader
    (`createLeanFfiKernel`), and `createVerifiedGuard` / `createVerifiedReducer` helpers.
  - Differential property-based oracle harness (`@denext/lean/oracle`).
  - `denext lean <init|check|build|status>` CLI verb with `rbac` and `state-machine` templates.
