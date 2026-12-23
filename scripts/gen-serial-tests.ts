// Rewrite `SERIAL_TESTS` in tests/serial-tests.ts from the scan (scripts/lib/serial-scan.ts): a
// test file that started changing process-wide state is added in path order, one that stopped is
// dropped with the comment above it, and every kept entry keeps its comment. A
// `SERIAL_SOURCE_EXEMPT` entry whose module is gone is dropped too. Run by
// `deno task regen`; tests/serial-tests.test.ts is the backstop.
//
//   deno run -A scripts/gen-serial-tests.ts

import { fromFileUrl } from "@std/path";
import { mutatingTestFiles } from "./lib/serial-scan.ts";

/** The list's file. */
export const SERIAL_LIST = fromFileUrl(new URL("../tests/serial-tests.ts", import.meta.url));

const OPEN = "export const SERIAL_TESTS: readonly string[] = [\n";

function sliceBlock(
  text: string,
  open: string,
  close: string,
  label: string,
): { bodyStart: number; bodyEnd: number; lines: string[] } {
  const start = text.indexOf(open);
  if (start < 0) throw new Error(`tests/serial-tests.ts: ${label} not found`);
  const bodyStart = start + open.length;
  const bodyEnd = text.indexOf(close, bodyStart);
  const raw = text.slice(bodyStart, bodyEnd).split("\n");
  const lines = raw.length > 0 && raw[raw.length - 1] === "" ? raw.slice(0, -1) : raw;
  return { bodyStart, bodyEnd, lines };
}

/**
 * `text` (tests/serial-tests.ts) with its `SERIAL_TESTS` entries made exactly `wanted`: entries
 * not wanted are removed with the comment lines directly above them, missing ones are inserted
 * before the first entry that sorts after them. Everything outside the array is untouched.
 */
export function rewriteSerialList(text: string, wanted: readonly string[]): string {
  const { bodyStart, bodyEnd, lines } = sliceBlock(text, OPEN, "];\n", "SERIAL_TESTS");
  const groups: { path: string; lines: string[] }[] = [];
  let pending: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*"([^"]+)",\s*$/);
    if (m) {
      groups.push({ path: m[1], lines: [...pending, line] });
      pending = [];
    } else pending.push(line);
  }
  const want = new Set(wanted);
  const kept = groups.filter((g) => want.has(g.path));
  const have = new Set(kept.map((g) => g.path));
  for (const path of [...want].filter((p) => !have.has(p)).sort()) {
    const at = kept.findIndex((g) => g.path > path);
    const group = { path, lines: [`  "${path}",`] };
    if (at < 0) kept.push(group);
    else kept.splice(at, 0, group);
  }
  const body = [...kept.flatMap((g) => g.lines), ...pending].map((l) => `${l}\n`).join("");
  return text.slice(0, bodyStart) + body + text.slice(bodyEnd);
}

const EXEMPT_OPEN = "export const SERIAL_SOURCE_EXEMPT: Readonly<Record<string, string>> = {\n";

/**
 * `text` (tests/serial-tests.ts) without the `SERIAL_SOURCE_EXEMPT` entries whose module no longer
 * exists (`exists` says so), each removed with its reason and the comment lines directly above it.
 * Everything else is untouched.
 */
export function dropStaleExemptions(text: string, exists: (path: string) => boolean): string {
  const { bodyStart, bodyEnd, lines } = sliceBlock(
    text,
    EXEMPT_OPEN,
    "};\n",
    "SERIAL_SOURCE_EXEMPT",
  );
  const groups: { path: string; lines: string[] }[] = [];
  let pending: string[] = [];
  for (const line of lines) {
    const key = line.match(/^ {2}"([^"]+)":/);
    if (key) {
      groups.push({ path: key[1], lines: [...pending, line] });
      pending = [];
    } else if (/^ {2}\/\//.test(line)) pending.push(line);
    else groups[groups.length - 1].lines.push(line);
  }
  const body = [...groups.filter((g) => exists(g.path)).flatMap((g) => g.lines), ...pending]
    .map((l) => `${l}\n`).join("");
  return text.slice(0, bodyStart) + body + text.slice(bodyEnd);
}

if (import.meta.main) {
  const root = fromFileUrl(new URL("..", import.meta.url));
  const original = await Deno.readTextFile(SERIAL_LIST);
  const text = dropStaleExemptions(original, (path) => {
    try {
      return Deno.statSync(`${root}${path}`).isFile;
    } catch {
      return false;
    }
  });
  const next = rewriteSerialList(text, await mutatingTestFiles());
  if (next !== original) await Deno.writeTextFile(SERIAL_LIST, next);
  console.log(
    next === original ? "tests/serial-tests.ts is current" : "rewrote tests/serial-tests.ts",
  );
}
