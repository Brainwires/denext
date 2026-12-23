// Shared lightweight helpers for desktop project migrations (Tauri & Electron).

import { join } from "@std/path";
import { parse as parseJsonc } from "@std/jsonc";
import { mfs } from "./migrate-io.ts";

/** Narrow `v` to a plain JSON-like object record, or null. */
export function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? v as Record<string, unknown>
    : null;
}

/** Return `v` if it is a non-empty string (after trimming check), else undefined. */
export function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/** Read and parse a JSON/JSONC file through `mfs`, returning null on error or non-object root. */
export async function readJsoncFile(path: string): Promise<Record<string, unknown> | null> {
  try {
    return asRecord(parseJsonc(await mfs.readTextFile(path)));
  } catch {
    return null;
  }
}

/** Extract merged `dependencies` + `devDependencies` from a parsed `package.json` record. */
export function readPkgDeps(pkg: Record<string, unknown> | null): Record<string, string> {
  return {
    ...(asRecord(pkg?.dependencies) as Record<string, string> ?? {}),
    ...(asRecord(pkg?.devDependencies) as Record<string, string> ?? {}),
  };
}

/** Normalize a tray icon path to a leading-slash public path. */
export function normalizeTrayIconPath(rawIcon: string): string {
  return rawIcon.startsWith("/") ? rawIcon : `/${rawIcon.replace(/^\.?\//, "")}`;
}

/** Collect string URL schemes from a config object's `schemes` field into `out`. */
export function collectSchemes(node: unknown, out: Set<string>): void {
  const rec = asRecord(node);
  if (!rec) return;
  if (typeof rec.schemes === "string" && rec.schemes.trim()) {
    out.add(rec.schemes.trim());
    return;
  }
  if (!Array.isArray(rec.schemes)) return;
  for (const s of rec.schemes) {
    if (typeof s === "string" && s.trim()) out.add(s.trim());
  }
}

async function listDirEntries(dir: string): Promise<Deno.DirEntry[]> {
  try {
    const list = await Array.fromAsync(mfs.readDir(dir));
    return list.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function collectDirChildren(
  entries: readonly Deno.DirEntry[],
  rel: string,
  skipDirs: ReadonlySet<string>,
  out: string[],
): string[] {
  const subdirs: string[] = [];
  for (const e of entries) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory && !skipDirs.has(e.name)) {
      subdirs.push(next);
    } else if (e.isFile) {
      out.push(next);
    }
  }
  return subdirs;
}

/** Walk all files under `root` (skipping `skipDirs`), returning sorted `/`-separated paths. */
export async function walkProjectFiles(
  root: string,
  skipDirs: ReadonlySet<string>,
): Promise<string[]> {
  const out: string[] = [];
  const stack: string[] = [""];
  while (stack.length > 0) {
    const rel = stack.pop()!;
    const entries = await listDirEntries(rel ? join(root, rel) : root);
    const subdirs = collectDirChildren(entries, rel, skipDirs, out);
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i]);
    }
  }
  return out;
}
