// CSV for auto-REST (RFC 4180): `Accept: text/csv` turns the JSON rows Postgres built into a
// header line and one line per row; `Content-Type: text/csv` turns a body into the objects an
// insert takes (an unquoted `NULL` cell is SQL NULL, as in PostgREST). Numbers keep the digits
// Postgres printed — the JSON is read with its source text when any number could lose precision
// or formatting under JS `Number`, so a `bigint` or exact `numeric` is never rounded.

import { RestError } from "./rest-parse.ts";

/** A number as Postgres printed it. */
class RawNumber {
  constructor(readonly source: string) {}
}

/** Matches JSON that may contain a number whose string form differs from `String(Number(s))`. */
const EXACT_NUMBER_RE =
  /\d{15}|[0-9]\.[0-9]*0(?![0-9])|[0-9][eE][+-]?[0-9]|-0(?![.0-9])|\d{8,}\.\d+|\d+\.\d{8,}/;

/** Matches a CSV cell text that must be RFC 4180 quoted. */
const NEEDS_QUOTE_RE = /[",\r\n]|^\s|\s$/;

/** `JSON.parse` keeping each number's source text when any number might lose exact formatting. */
function parseKeepingNumbers(text: string): { rows: unknown; exact: boolean } {
  if (!EXACT_NUMBER_RE.test(text)) {
    return { rows: JSON.parse(text), exact: false };
  }
  const rows = JSON.parse(
    text,
    ((_key: string, value: unknown, context?: { source?: string }) =>
      typeof value === "number" && context?.source !== undefined
        ? new RawNumber(context.source)
        : value) as (key: string, value: unknown) => unknown,
  );
  return { rows, exact: true };
}

/** Restore nested numbers (inside a json cell) to plain JSON text. */
function nestedJson(value: unknown, exact: boolean): string {
  return exact
    ? JSON.stringify(value, (_k, v) => v instanceof RawNumber ? Number(v.source) : v)
    : JSON.stringify(value);
}

/** Quote a string cell when needed per RFC 4180. */
function quoteIfNeeded(text: string): string {
  return NEEDS_QUOTE_RE.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** One CSV cell. */
function cell(value: unknown, exact: boolean): string {
  if (value === null || value === undefined) return "";
  const type = typeof value;
  if (type === "string") return quoteIfNeeded(value as string);
  if (type === "number") return String(value);
  if (type === "boolean") return value ? "true" : "false";
  if (exact && value instanceof RawNumber) return value.source;
  return quoteIfNeeded(nestedJson(value, exact));
}

/**
 * Rows (Postgres's JSON array text) → CSV: a header from the first row's keys, then one line
 * per row. No rows → an empty body.
 *
 * @param json The JSON array text.
 * @returns The CSV text.
 */
export function csvFromJson(json: string): string {
  const { rows, exact } = parseKeepingNumbers(json);
  if (!Array.isArray(rows) || rows.length === 0) return "";
  const first = rows[0];
  if (first === null || typeof first !== "object" || (exact && first instanceof RawNumber)) {
    const out: string[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) out[i] = cell(rows[i], exact);
    return out.join("\n") + "\n";
  }
  const columns = Object.keys(first);
  const colCount = columns.length;
  const lines: string[] = new Array(rows.length + 1);
  if (colCount === 0) {
    lines.fill("");
    return lines.join("\n") + "\n";
  }
  let header = quoteIfNeeded(columns[0]);
  for (let j = 1; j < colCount; j++) header += "," + quoteIfNeeded(columns[j]);
  lines[0] = header;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as Record<string, unknown>;
    let line = cell(row[columns[0]], exact);
    for (let j = 1; j < colCount; j++) line += "," + cell(row[columns[j]], exact);
    lines[i + 1] = line;
  }
  return lines.join("\n") + "\n";
}

/** One CSV cell as read: its text, and whether it was quoted. */
interface ReadCell {
  text: string;
  quoted: boolean;
}

/** Read one quoted cell starting at the opening quote; returns the cell and the next index. */
function quotedCell(text: string, at: number): { cell: ReadCell; next: number } {
  let i = at + 1;
  const firstClose = text.indexOf('"', i);
  if (firstClose < 0) {
    throw new RestError(400, "PGRST102", "the CSV body has an unterminated quote");
  }
  if (text.charCodeAt(firstClose + 1) !== 34 /* " */) {
    return { cell: { text: text.slice(i, firstClose), quoted: true }, next: firstClose + 1 };
  }
  let value = text.slice(i, firstClose) + '"';
  i = firstClose + 2;
  for (;;) {
    const close = text.indexOf('"', i);
    if (close < 0) throw new RestError(400, "PGRST102", "the CSV body has an unterminated quote");
    value += text.slice(i, close);
    if (text.charCodeAt(close + 1) === 34 /* " */) {
      value += '"';
      i = close + 2;
    } else return { cell: { text: value, quoted: true }, next: close + 1 };
  }
}

/** Read one unquoted cell starting at `at`; returns the cell and the next delimiter index. */
function unquotedCell(text: string, at: number, len: number): { cell: ReadCell; next: number } {
  let i = at;
  while (i < len) {
    const ch = text.charCodeAt(i);
    if (ch === 44 /* , */ || ch === 13 /* \r */ || ch === 10 /* \n */) break;
    i++;
  }
  return { cell: { text: text.slice(at, i), quoted: false }, next: i };
}

/** Advance past a single `\r`, `\n`, or `\r\n` record terminator at `i`. */
function skipLineBreak(text: string, i: number, len: number): number {
  let next = i;
  if (next < len && text.charCodeAt(next) === 13 /* \r */) next++;
  if (next < len && text.charCodeAt(next) === 10 /* \n */) next++;
  return next;
}

/** Whether a parsed CSV row is a single empty unquoted cell (e.g. a trailing blank line). */
function isBlankRow(row: readonly ReadCell[]): boolean {
  return row.length === 1 && row[0].text === "" && !row[0].quoted;
}

/** Split CSV text into records of cells in O(N) time. */
function records(text: string): ReadCell[][] {
  const out: ReadCell[][] = [];
  const len = text.length;
  let row: ReadCell[] = [];
  let i = 0;
  while (i <= len) {
    const { cell, next } = i < len && text.charCodeAt(i) === 34 /* " */
      ? quotedCell(text, i)
      : unquotedCell(text, i, len);
    row.push(cell);
    i = next;
    if (i < len && text.charCodeAt(i) === 44 /* , */) {
      i++;
      continue;
    }
    if (!isBlankRow(row)) out.push(row);
    row = [];
    i = skipLineBreak(text, i, len);
    if (i >= len) break;
  }
  return out;
}

/**
 * A CSV body → the objects an insert takes: the first line names the columns; an unquoted
 * `NULL` is null, every other cell a string (Postgres parses it into the column's type).
 *
 * @param text The CSV text.
 * @returns The rows.
 * @throws {RestError} `PGRST102` for an unterminated quote or a row of the wrong width.
 */
export function rowsFromCsv(text: string): Record<string, string | null>[] {
  const [header, ...rest] = records(text);
  if (!header) throw new RestError(400, "PGRST102", "the CSV body is empty");
  const colCount = header.length;
  const columns: string[] = new Array(colCount);
  for (let i = 0; i < colCount; i++) columns[i] = header[i].text;
  const rows: Record<string, string | null>[] = new Array(rest.length);
  for (let n = 0; n < rest.length; n++) {
    const record = rest[n];
    if (record.length !== colCount) {
      throw new RestError(
        400,
        "PGRST102",
        `CSV row ${n + 2} has ${record.length} cells; the header names ${colCount}`,
      );
    }
    const row: Record<string, string | null> = {};
    for (let i = 0; i < colCount; i++) {
      const c = record[i];
      const value = !c.quoted && c.text === "NULL" ? null : c.text;
      const col = columns[i];
      if (col === "__proto__") {
        Object.defineProperty(row, col, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        row[col] = value;
      }
    }
    rows[n] = row;
  }
  return rows;
}
