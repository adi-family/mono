import { formatFileSize, type DbQueryResult } from "../../../lib/files";

export const PAGE_SIZE = 100;

/** How many characters of a cell the table shows. */
const SHOWN_CHARS = 1000;

/** The start of a cell that has more characters than that. */
const SHOWN_START = new RegExp(`^.{${SHOWN_CHARS}}(?=.)`, "su");

/** A decimal number in the forms that SQLite reads to the end. */
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

const LINE_BREAK = /\r\n?|\n/g;

export type SqliteTab = "data" | "sql" | "schema";

/** A value of a table with its type, as `typedSql` reads it. */
export interface SqliteCell {
  type: "null" | "integer" | "real" | "text" | "blob";
  /**
   * The text itself, or the literal that SQLite writes for any other value. A page may have only the
   * start of it, and has only the size in bytes of a blob outside the primary key.
   */
  text: string;
}

/** One page of a table, as `pageSql` reads it. */
export interface SqlitePage extends DbQueryResult {
  rows: SqliteCell[][];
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
  /** The cell that was clicked, and all of it once a cut one is read. */
  cell: SqliteCell;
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

/** The text of a cell, as much of it as the page has. */
export function cellText({ type, text }: SqliteCell): string {
  if (type === "real") return String(Number(text));
  if (type === "blob" && !text.startsWith("X")) return `BLOB · ${formatFileSize(Number(text))}`;
  return text;
}

/**
 * Whether the table shows only the start of a cell. The page may hold no more than that start, so
 * all of the cell has to be read before it is edited.
 */
export function isCut(cell: SqliteCell): boolean {
  return SHOWN_START.test(cellText(cell));
}

/** A cell as the table shows it. */
export function shownCell(cell: SqliteCell): string {
  const text = cellText(cell);
  const start = SHOWN_START.exec(text);
  return start ? `${start[0]}…` : text;
}

/**
 * Reads a value as its type and its text, like `integer:42` or `text:Hello`. Read as it is, a blob
 * arrives as base64, which looks like any text, and `JSON.parse` rounds an integer beyond 2^53.
 */
function typedSql(value: string, text = value, blob = `quote(${value})`): string {
  return (
    `typeof(${value}) || ':' || CASE typeof(${value}) ` +
    `WHEN 'text' THEN ${text} WHEN 'blob' THEN ${blob} ELSE quote(${value}) END`
  );
}

/** Takes apart what `typedSql` put together. */
export function readCell(answer: unknown): SqliteCell {
  const typed = String(answer);
  const end = typed.indexOf(":");
  return { type: typed.slice(0, end) as SqliteCell["type"], text: typed.slice(end + 1) };
}

/**
 * Reads `?1` rows of a table or a view after the first `?2`. Of a text that is too long for the
 * table it reads one character more than is shown, by which `isCut` tells it from a whole one, and of
 * a blob it reads the size, or its first bytes if it is a key. Without a rowid the primary key is
 * read whole, because `rowKey` finds rows by it.
 *
 * The condition measures the start and not the cell: `substr` ends at a NUL character, so a text
 * with an early one would come back short and look whole. Such a text is read whole instead.
 *
 * The columns are named with their table, because SQLite takes a quoted name that it does not know
 * for a text.
 *
 * A view is read by a plain `SELECT *` in a subquery, which SQLite keeps apart because it has an
 * OFFSET. With the functions called on the view itself, SQLite would sort all rows of a view that has
 * an ORDER BY, with every cell whole, for each page. The columns of any other view it would compute
 * again for each of their uses here. A table is read without the subquery, which loads all of every
 * cell, blobs too.
 */
export function pageSql(
  table: string,
  columns: string[],
  {
    isView,
    hasRowid,
    keyColumns,
  }: Pick<SqlitePage, "hasRowid" | "keyColumns"> & { isView: boolean },
): string {
  const cells = columns.map((name) => {
    const cell = `t.${quoteIdent(name)}`;
    const start = `substr(${cell}, 1, ${SHOWN_CHARS + 1})`;
    const text = `CASE WHEN length(${start}) > ${SHOWN_CHARS} THEN ${start} ELSE ${cell} END`;
    const isKey = keyColumns.includes(name);
    const read =
      isKey && !hasRowid
        ? typedSql(cell)
        : typedSql(cell, text, isKey ? `quote(${start})` : `length(${cell})`);
    return `${read} AS ${quoteIdent(name)}`;
  });
  if (hasRowid) cells.unshift(`${typedSql("t.rowid")} AS __adi_rowid__`);
  const rows = isView
    ? `(SELECT * FROM ${quoteIdent(table)} LIMIT ?1 OFFSET ?2) AS t`
    : `${quoteIdent(table)} AS t LIMIT ?1 OFFSET ?2`;
  return `SELECT ${cells.join(", ")} FROM ${rows}`;
}

/** Reads all of one cell, or the size of a blob. */
export function cellSql(table: string, colName: string, key: RowKey): string {
  const cell = `t.${quoteIdent(colName)}`;
  const read = typedSql(cell, cell, `length(${cell})`);
  return `SELECT ${read} FROM ${quoteIdent(table)} AS t WHERE ${key.where}`;
}

/** What finds a row of a page again, or null when the table has neither a rowid nor a key. */
export function rowKey(page: SqlitePage, row: SqliteCell[]): RowKey | null {
  if (!page.hasRowid && page.keyColumns.length === 0) return null;
  const params: string[] = [];
  const equals = (column: string, { type, text }: SqliteCell) => {
    // SQLite's own literal is exact. JSON rounds a number and has no blobs, and a text that is cast
    // to a number finds `'5'` as well as `5` in a column without a type.
    if (type !== "text") return `${column} = ${text}`;
    params.push(text);
    return `${column} = ?${params.length}`;
  };
  const where = page.hasRowid
    ? equals("rowid", row[0])
    : page.keyColumns
        .map((name) => equals(quoteIdent(name), row[page.columns.indexOf(name)]))
        .join(" AND ");
  return { where, params };
}

/** Where the row of a key is on a page, or -1. */
export function findRow(page: SqlitePage, key: RowKey): number {
  const wanted = JSON.stringify(key);
  return page.rows.findIndex((row) => JSON.stringify(rowKey(page, row)) === wanted);
}

/** What the field of a cell starts with. */
export function cellInput(cell: SqliteCell): { value: string; isNull: boolean } {
  const isNull = cell.type === "null";
  return { value: isNull ? "" : cellText(cell), isNull };
}

/** Whether the text of a cell has several lines. An input would drop its line breaks. */
export function hasLines(cell: SqliteCell): boolean {
  return cellText(cell).search(LINE_BREAK) >= 0;
}

/** A typed text with the line breaks that the one before it had, because a textarea gives only `\n`. */
function withBreaksOf(before: string, typed: string): string {
  const breaks = before.match(LINE_BREAK) ?? ["\n"];
  let next = 0;
  return typed.replace(LINE_BREAK, () => breaks[next++] ?? breaks[0]);
}

/**
 * Saves the text of a field, which is null for NULL. The answer is null when that is still the text
 * the field opened with: it may be less exact than the cell, or older than what the cell has now.
 */
export function updateSql(
  table: string,
  { key, colName, cell }: Pick<EditingCellState, "key" | "colName" | "cell">,
  typed: string | null,
  declType: string,
): { sql: string; params: unknown[] } | null {
  const before = cellInput(cell);
  const text = typed === null ? null : withBreaksOf(before.value, typed);
  if (text === (before.isNull ? null : before.value)) return null;
  const param = `?${key.params.length + 1}`;
  const number = text?.trim() ?? "";
  // JSON would round it as a number, and a column without a type would keep it as a text.
  const isNumber = (cell.type === "integer" || cell.type === "real") && NUMBER.test(number);
  return {
    sql:
      `UPDATE ${quoteIdent(table)} SET ${quoteIdent(colName)} = ` +
      `${isNumber ? `CAST(${param} AS NUMERIC)` : param} WHERE ${key.where}`,
    params: [
      ...key.params,
      isNumber ? number : coerceSqlInput(text ?? "", text === null, declType),
    ],
  };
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
