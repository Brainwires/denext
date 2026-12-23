# Denext Reproducible Benchmarks

Self-contained benchmark harness measuring Denext's core server, JSX/SSR, router, cold-start, client build, and binary-vs-JSON IPC framing performance on your own machine, plus a fast performance-budget regression gate.

## Quick start

Run the full reproducible benchmark suite on Denext's pinned Deno runtime:

```sh
deno run -A scripts/toolchain-deno.ts run -A scripts/bench/run.ts
```

This writes structured JSON to [`benchmarks/results.json`](./results.json) and prints a Markdown summary table to stdout.

### Useful flags

| Flag              | Purpose                                                                              |
| ----------------- | ------------------------------------------------------------------------------------ |
| `--quick`         | Reduced iteration counts for fast local smoke runs                                   |
| `--json`          | Emit the raw JSON report to stdout instead of Markdown                               |
| `--out <path>`    | Write JSON report to a custom path (default: `benchmarks/results.json`)              |
| `--md-out <path>` | Also save the Markdown table to a file                                               |
| `--no-adapters`   | Skip probing optional external runtimes (`node`, `bun`, `next`, `tauri`, `electron`) |
| `--no-write`      | Do not write `benchmarks/results.json`                                               |

## Performance regression gate

Run the fast budget check (inspired by `rtci`'s perf regression tests):

```sh
deno run -A scripts/toolchain-deno.ts run -A scripts/bench/check-perf.ts
```

Flags:

- `--json`: machine-readable pass/fail report
- `--budget-multiplier <n>`: relax or tighten latency budgets (default `1.0`; e.g., `2.0` on noisy shared CI)

## Workloads measured

1. **JSX tree creation (`jsx.createTree.50rows`)** — constructs a realistic dashboard tree (header, 4 KPI cards, 50-row table with escaped text and attributes).
2. **SSR `renderToString` (`ssr.renderToString.50rows`)** — renders the 50-row dashboard tree to HTML string (ops/sec and p50/p95/p99 latency).
3. **Router matching (`router.match.100routes`)** — matches static, dynamic (`[year]/[slug]`), catch-all (`[...path]`), and API routes against a 100+ route manifest.
4. **In-process HTTP dispatch (`http.inProcessApi`, `http.inProcessPageSsr`)** — executes full `createApp()` `Request -> Response` cycles for both JSON API routes and SSR page routes.
5. **Runtime cold start (`startup.runtimeColdStart`)** — spawns Denext's Deno toolchain to boot `mod.ts` and execute an SSR render.
6. **Client bundle & build (`build.minimalApp`)** — runs `cli.ts build` against a minimal isolated Denext fixture containing a layout, page, and `"use client"` island.
7. **Binary vs Base64-JSON IPC framing** — compares zero-copy `Uint8Array` binary framing (12-byte header + raw payload) against `JSON.stringify` + Base64 encoding across 1 KB, 64 KB, and 256 KB payloads.
8. **Optional adapters (`node`, `bun`, `next`, `tauri`, `electron`)** — automatically runs when detected on `PATH` and reports `"not installed"` gracefully when absent.
