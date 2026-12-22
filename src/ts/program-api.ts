// TypeScript's program API (a checker over a project: symbols, types, signatures), for denext's
// own tooling only: the parity extractors in scripts/parity/ read React's, Next.js's and React
// Native's declarations through it. This is the one module that names it, so bumping the pinned
// TypeScript 7.1 release is one edit here. Not published (deno.json `publish.exclude`): the
// framework itself never loads TypeScript, so it stays free of npm at run time.
//
// TypeScript 7.1 ships the stable IPC client on `typescript/async` + `typescript/ast` (replacing
// 7.0's `typescript/unstable/*` subpaths; the sync client needs raw pipe descriptors Deno's
// `node:child_process` doesn't expose).

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import process from "node:process";
// deno-lint-ignore no-import-prefix -- self-resolved npm seam for parity scripts running outside deno.json
import * as Api from "npm:typescript@7.1.2/async";
export * as ts from "npm:typescript@7.1.2/async";
export { SyntaxKind } from "npm:typescript@7.1.2/ast";

/** The exact `typescript` version the API above is pinned to (a parity install's dependency). */
export const TYPESCRIPT_API_VERSION = "7.1.2";

/**
 * Resolve the platform `tsc` binary for TypeScript 7.1 from Deno's npm cache (or `node_modules`).
 * TypeScript 7.1's built-in `getExePath()` walks parent `node_modules/` directories unless PnP is
 * active, which misses Deno's global npm cache when no local `node_modules/` exists.
 */
function resolveTypeScriptExePath(): string {
  const pkg = createRequire(import.meta.resolve("npm:typescript@7.1.2/package.json"))
    .resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`);
  return join(dirname(pkg), "lib", process.platform === "win32" ? "tsc.exe" : "tsc");
}

/**
 * Create a TypeScript 7.1 program API session wired to the resolved platform `tsc` executable.
 *
 * @param options Working directory for the compiler session.
 * @returns A live `ts.API` instance; call `await api.close()` when done.
 */
export function createTypeScriptApi(options: { cwd?: string } = {}): Api.API {
  return new Api.API({ ...options, tsserverPath: resolveTypeScriptExePath() });
}

/**
 * Open the project `config` (a tsconfig.json path) in a new snapshot of `api`'s compiler session.
 * The snapshot lives until `api.close()`.
 *
 * @param api A program API session (`createTypeScriptApi({ cwd })`).
 * @param config The project's tsconfig.json path.
 * @returns The configured project: its `program` and `checker`.
 */
export async function openConfiguredProject(api: Api.API, config: string): Promise<Api.Project> {
  const snapshot = await api.createSnapshot({ openProjects: [config] });
  const project = snapshot.getConfiguredProject(config);
  if (!project) throw new Error(`typescript did not open ${config}`);
  return project;
}
