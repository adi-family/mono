import type { DbQueryResult } from "../../../lib/files";

export const PAGE_SIZE = 100;

/** How many characters of a cell the table shows. */
const SHOWN_CHARS = 1000;

/** The start of a cell that has more characters than that. */
const SHOWN_START = new RegExp(`^.{${SHOWN_CHARS}}(?=.)`, "su");

export type SqliteTab = "data" | "sql" | "schema";

/** One page of a table, as `pageSql` reads it. */
export interface SqlitePage extends DbQueryResult {
  /** Whether the first column is the rowid. */
  hasRowid: boolean;
  /** The columns of the primary key. */
  keyColumns: string[];
}

/** A condition that finds one row again. */
export interface RowKey {
  where: string;
  params: unknown[];
}

export interface EditingCellState {
  key: RowKey;
  colName: string;
  /** Undefined until all of a cut cell is read. Its field opens only then. */
  value: string | undefined;
  isNull: boolean;
  /** Whether the field takes the focus when it opens. */
  autoFocus: boolean;
}

export type InsertDraft = Record<string, { value: string; isNull: boolean }>;

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/**
 * Whether the table shows only the start of a cell. The page may hold no more than that start, so
 * all of the cell has to be read before it is edited.
 */
export function isCut(value: unknown): boolean {
  return SHOWN_START.test(formatCell(value));
}

/** A cell as the table shows it. */
export function shownCell(value: unknown): string {
  const text = formatCell(value);
  const start = SHOWN_START.exec(text);
  return start ? `${start[0]}…` : text;
}

/**
 * Reads `?1` rows of a table after the first `?2`. Of a cell that is too long for the table it reads
 * one character more than is shown, by which `isCut` tells it from a whole one. The primary key is
 * read whole, because `rowKey` finds rows by it.
 *
 * The condition measures the start and not the cell: `substr` ends at a NUL character, so a text
 * with an early one would come back short and look whole. Such a text is read whole instead.
 *
 * The columns are named with their table, because SQLite takes a quoted name that it does not know
 * for a text.
 */
export function pageSql(
  table: string,
  columns: string[],
  { hasRowid, keyColumns }: Pick<SqlitePage, "hasRowid" | "keyColumns">,
): string {
  const cells = columns.map((name) => {
    const cell = `t.${quoteIdent(name)}`;
    const start = `substr(${cell}, 1, ${SHOWN_CHARS + 1})`;
    const read = keyColumns.includes(name)
      ? cell
      : `CASE WHEN length(${start}) > ${SHOWN_CHARS} THEN ${start} ELSE ${cell} END`;
    return `${read} AS ${quoteIdent(name)}`;
  });
  if (hasRowid) cells.unshift("t.rowid AS __adi_rowid__");
  return `SELECT ${cells.join(", ")} FROM ${quoteIdent(table)} AS t LIMIT ?1 OFFSET ?2`;
}

/** Reads all of one cell. */
export function cellSql(table: string, colName: string, key: RowKey): string {
  return `SELECT t.${quoteIdent(colName)} FROM ${quoteIdent(table)} AS t WHERE ${key.where}`;
}

/** What finds a row of a page again, or null when the table has neither a rowid nor a key. */
export function rowKey(page: SqlitePage, row: unknown[]): RowKey | null {
  if (page.hasRowid) return { where: "rowid = ?1", params: [row[0]] };
  if (page.keyColumns.length === 0) return null;
  return {
    where: page.keyColumns.map((name, i) => `${quoteIdent(name)} = ?${i + 1}`).join(" AND "),
    params: page.keyColumns.map((name) => row[page.columns.indexOf(name)]),
  };
}

/** Where the row of a key is on a page, or -1. */
export function findRow(page: SqlitePage, key: RowKey): number {
  const wanted = JSON.stringify(key);
  return page.rows.findIndex((row) => JSON.stringify(rowKey(page, row)) === wanted);
}

/** What the field of a cell starts with. */
export function cellInput(value: unknown): { value: string; isNull: boolean } {
  const isNull = value === null || value === undefined;
  return { value: isNull ? "" : formatCell(value), isNull };
}

/** Coerce user-typed string into a SQLite JSON bind value based on column affinity. */
export function coerceSqlInput(raw: string, isNull: boolean, declType: string): unknown {
  if (isNull) return null;
  const upper = declType.toUpperCase();
  const trimmed = raw.trim();
  if (
    trimmed === "" &&
    (upper.includes("INT") || upper.includes("REAL") || upper.includes("NUM"))
  ) {
    return null;
  }
  if (upper.includes("INT") && /^-?\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n)) return n;
  }
  if (
    (upper.includes("REAL") || upper.includes("FLOA") || upper.includes("DOUB")) &&
    trimmed !== ""
  ) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}
