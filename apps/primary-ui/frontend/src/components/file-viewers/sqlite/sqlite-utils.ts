export const PAGE_SIZE = 100;

export type SqliteTab = "data" | "sql" | "schema";

export interface EditingCellState {
  rowIndex: number;
  colName: string;
  value: string;
  isNull: boolean;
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
