// A SPA export names its entry and stylesheet by content (`index-HASH.js`, `index-HASH.css`), so
// a test reads them through the shell that links them rather than by a fixed name.

import { join } from "@std/path";

/** The export-relative files the shell (`<out>/index.html`) links. */
export interface SpaExportFiles {
  /** The entry script (`_denext/client/index-ABCD2345.js`). */
  readonly entry: string;
  /** The stylesheet, or null when the app has none. */
  readonly style: string | null;
}

/**
 * Read the entry script and stylesheet paths from an export's shell.
 *
 * @param out The export directory.
 * @param basePath The `basePath` the shell's URLs carry, removed from them.
 * @returns The export-relative paths (`/`-separated, no leading slash).
 */
export async function spaExportFiles(out: string, basePath = ""): Promise<SpaExportFiles> {
  const html = await Deno.readTextFile(join(out, "index.html"));
  const rel = (url: string) => url.slice(basePath.length).replace(/^\//, "");
  // The last of each: the shell writes its own after any `spa.head` markup.
  const last = (re: RegExp) => [...html.matchAll(re)].at(-1)?.[1];
  const entry = last(/<script type="module" src="([^"]+)"/g);
  if (!entry) throw new Error(`the shell links no entry script:\n${html}`);
  const style = last(/<link rel="stylesheet" href="([^"]+)"/g);
  return { entry: rel(entry), style: style ? rel(style) : null };
}

/**
 * The text of the export's entry script.
 *
 * @param out The export directory.
 */
export async function readSpaExportEntry(out: string): Promise<string> {
  const { entry } = await spaExportFiles(out);
  return await Deno.readTextFile(join(out, ...entry.split("/")));
}
