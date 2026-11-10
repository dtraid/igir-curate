// Small helpers shared by every module: errors, text escapes, CSV, tables, sorting.

import { readFileSync } from "node:fs";

/** A problem the user can fix (bad config, bad table, unsafe plan). The CLI prints the message, no stack. */
export class UserError extends Error {}

/** Plain code-point order, the order Python's sorted() gives. Never locale-aware. */
export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const cmpLower = (a: string, b: string): number => cmp(a.toLowerCase(), b.toLowerCase());

export const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decode the XML entities a DAT uses: the five named ones and numeric references. */
export const htmlUnescape = (text: string): string =>
  text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
    if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
    return ENTITIES[body] ?? whole;
  });

/** Escape text for an XML element body. */
export const htmlEscape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Escape text so a JavaScript RegExp matches it literally. */
export const jsEscape = (text: string): string => text.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");

/** Compile a JavaScript "/pattern/flags" string. A string without slashes is the pattern itself. */
export const jsRegex = (text: string): RegExp => {
  const match = /^\/(.*)\/([a-z]*)$/s.exec(text);
  return match ? new RegExp(match[1] ?? "", match[2]) : new RegExp(text);
};

/** Parse CSV text (RFC 4180: quoted cells, doubled quotes, line breaks inside quotes) into rows of cells. */
export const parseCsv = (text: string): string[][] => {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length > 0) rows.push([...row, cell]);
  return rows;
};

export type CsvRow = Record<string, string>;

/**
 * Read a CSV file as one record per row, keyed by the header. Stops with a clear
 * error when a needed column is missing, which is how a changed igir report format shows.
 */
export const readCsv = (path: string, needed: string[] = []): CsvRow[] => {
  const [header = [], ...rows] = parseCsv(readFileSync(path, "utf8"));
  const missing = needed.filter((column) => !header.includes(column));
  if (missing.length > 0) {
    throw new UserError(
      `${path}: the report has no column ${missing.map((m) => `'${m}'`).join(", ")}. ` +
        "This igir version writes another report format. Pin a tested version in config.toml, for example igir = [\"bunx\", \"--bun\", \"igir@5\"].",
    );
  }
  return rows.map((cells) => Object.fromEntries(header.map((name, i) => [name, cells[i] ?? ""])));
};

const csvCell = (value: string): string => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/** Format rows as CSV text with CRLF line ends. */
export const formatCsv = (rows: string[][]): string => rows.map((row) => `${row.map(csvCell).join(",")}\r\n`).join("");

export type TableRow = { line: number; cells: string[] };

/** Tab-separated rows with at least `columns` cells. `#` starts a comment line. */
export const readTable = (path: string, columns: number): TableRow[] =>
  readFileSync(path, "utf8")
    .split(/\r?\n/)
    .map((raw, i) => ({ line: i + 1, text: raw.trim() }))
    .filter(({ text }) => text !== "" && !text.startsWith("#"))
    .map(({ line, text }) => {
      const cells = text.split("\t").map((cell) => cell.trim());
      if (cells.length < columns || cells.slice(0, columns).some((cell) => cell === "")) {
        throw new UserError(`${path}:${line}: expected ${columns} tab-separated values`);
      }
      return { line, cells };
    });

const pad = (n: number): string => String(n).padStart(2, "0");

/** Local time as 2026-11-10_09-30-05, for report file names. */
export const timestamp = (now: Date = new Date()): string =>
  `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;

/** Local date as 2026-11-10. */
export const isoDate = (now: Date = new Date()): string => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

/** Group values by a key, keeping first-seen key order. */
export const groupBy = <T, K>(values: Iterable<T>, key: (value: T) => K): Map<K, T[]> => {
  const groups = new Map<K, T[]>();
  for (const value of values) {
    const k = key(value);
    const group = groups.get(k);
    if (group) group.push(value);
    else groups.set(k, [value]);
  }
  return groups;
};
