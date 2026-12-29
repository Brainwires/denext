// Realpath containment helpers shared by `denext ui` (`@denext/ui`) and `denext mcp`
// (`src/mcp/{explain,inspect,tools}.ts`): resolve the nearest existing ancestor of an absolute
// path (refusing dangling symlinks) and check whether one real path stays inside another.

import { resolve } from "@std/path";

/** A path through a dangling symlink: writing it would create the link's target, wherever it points. */
function danglingError(path: string): Error {
  return new Error(`denext: ${path} is outside the project (a dangling symlink is on its path)`);
}

/** Whether `path` is a symlink whose target does not exist. */
async function isDanglingSymlink(path: string): Promise<boolean> {
  return (await Deno.lstat(path).catch(() => null))?.isSymlink === true;
}

/** {@linkcode isDanglingSymlink}, synchronously. */
function isDanglingSymlinkSync(path: string): boolean {
  try {
    return Deno.lstatSync(path).isSymlink;
  } catch {
    return false;
  }
}

/**
 * The realpath of `path`, or of its nearest existing ancestor when it does not exist yet. Also
 * the MCP tools' containment re-check (a lexically-inside path through a symlink is outside).
 * A dangling symlink on the path is refused: writing through it would create its target.
 *
 * @param path An absolute path.
 * @returns The realpath of it or its nearest existing ancestor.
 * @throws When a dangling symlink is on the path.
 */
export async function realPathOfNearest(path: string): Promise<string> {
  let current = path;
  for (let i = 0; i < 64; i++) {
    try {
      return await Deno.realPath(current);
    } catch {
      if (await isDanglingSymlink(current)) throw danglingError(path);
      const parent = resolve(current, "..");
      if (parent === current) return current;
      current = parent;
    }
  }
  return current;
}

/**
 * {@linkcode realPathOfNearest}, synchronously (for a caller that is synchronous by contract).
 *
 * @param path An absolute path.
 * @returns The realpath of it or its nearest existing ancestor.
 * @throws When a dangling symlink is on the path.
 */
export function realPathOfNearestSync(path: string): string {
  let current = path;
  for (let i = 0; i < 64; i++) {
    try {
      return Deno.realPathSync(current);
    } catch {
      if (isDanglingSymlinkSync(current)) throw danglingError(path);
      const parent = resolve(current, "..");
      if (parent === current) return current;
      current = parent;
    }
  }
  return current;
}

/**
 * Whether `p` is `dir` itself or lives under it (both real paths).
 *
 * @param p The path.
 * @param dir The directory.
 * @returns Whether `p` is inside `dir`.
 */
export function within(p: string, dir: string): boolean {
  return p === dir || p.startsWith(dir + "/") || p.startsWith(dir + "\\");
}
