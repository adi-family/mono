import { settingsRequest, type SettingsProject } from "./settings-api";

/*
 * Shared SQLite Store (`/api/db*`).
 * Read (`POST /db/query`) and Write (`POST /db/exec`) are intentionally separate endpoints
 * backed by read-only vs read-write SQLite connections on the server.
 */

export const DB_PREVIEW_LIMIT = 50;

export type DbInfoDto = {
  project?: string | null;
  path: string;
  bytes: number;
  tables: number;
};

export type DbState = {
  databases: DbInfoDto[];
};

export type DbScope = {
  project: string | null;
  table: string | null;
};

export type DbColumnDto = {
  name: string;
  decl_type: string;
  notnull: boolean;
  pk: boolean;
};

export type DbTableDto = {
  name: string;
  kind: string;
  rows: number;
  columns: DbColumnDto[];
};

export type DbTablesState = {
  project?: string | null;
  tables: DbTableDto[];
};

export type DbSchema = {
  project?: string | null;
  schema: string;
};

export type DbQuery = {
  project: string | null;
  sql: string;
  params: unknown[];
};

export type DbQueryResult = {
  columns: string[];
  rows: unknown[][];
};

export type DbExecResult = {
  changes: number;
  last_insert_rowid: number;
};

// ---- Query keys & API helpers --------------------------------------------------------------

export const dbListKey = (source?: string) => ["settings-db-list", source ?? ""] as const;

export const dbTablesKey = (source: string | undefined, project: string | null) =>
  ["settings-db-tables", source ?? "", project ?? ""] as const;

export const loadDatabases =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<DbState>(source, "/db", undefined, signal);

export const loadDbTables =
  (source: string | undefined, project: string | null) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<DbTablesState>(source, "/db/tables", { project, table: null }, signal);

export const fetchDbSchema = (
  source: string | undefined,
  project: string | null,
  table: string | null = null,
) => settingsRequest<DbSchema>(source, "/db/schema", { project, table });

export const runDbQuery = (
  source: string | undefined,
  project: string | null,
  sql: string,
  params: unknown[] = [],
) => settingsRequest<DbQueryResult>(source, "/db/query", { project, sql, params });

export const execDbSql = (
  source: string | undefined,
  project: string | null,
  sql: string,
  params: unknown[] = [],
) => settingsRequest<DbExecResult>(source, "/db/exec", { project, sql, params });

// ---- Pure helpers --------------------------------------------------------------------------

/** Stable key for a database scope (`""` for global, otherwise the project id). */
export function dbScopeKey(project: string | null | undefined): string {
  return project?.trim() ? project.trim() : "";
}

/** Display label for a database scope: `"global"` or the project's name (falling back to id). */
export function dbScopeLabel(
  project: string | null | undefined,
  projects: readonly SettingsProject[] = [],
): string {
  const key = dbScopeKey(project);
  if (!key) return "global";
  return projects.find((p) => p.id === key)?.name ?? key;
}

/** Sort databases with global first, then project scopes alphabetically by id. */
export function sortDatabases(databases: readonly DbInfoDto[]): DbInfoDto[] {
  return [...databases].sort((a, b) => {
    const ka = dbScopeKey(a.project);
    const kb = dbScopeKey(b.project);
    if (!ka && kb) return -1;
    if (ka && !kb) return 1;
    return ka.localeCompare(kb);
  });
}

/** Build a SQLite-safe preview SELECT statement for a table or view. */
export function buildPreviewSql(tableName: string, limit = DB_PREVIEW_LIMIT): string {
  const quoted = tableName.replaceAll('"', '""');
  return `SELECT * FROM "${quoted}" LIMIT ${limit}`;
}

/** Format a table's columns into a compact one-line summary. */
export function formatColumnSummary(columns: readonly DbColumnDto[]): string {
  if (columns.length === 0) return "—";
  return columns
    .map((col) => {
      const parts = [col.name];
      if (col.decl_type) parts.push(col.decl_type);
      if (col.pk) parts.push("pk");
      else if (col.notnull) parts.push("not null");
      return parts.join(" ");
    })
    .join(", ");
}

/** Format a JSON result cell for table display, distinguishing `NULL` from empty strings. */
export function formatCellValue(value: unknown): { text: string; isNull: boolean } {
  if (value === null || value === undefined) {
    return { text: "NULL", isNull: true };
  }
  if (typeof value === "string") {
    return { text: value, isNull: false };
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return { text: String(value), isNull: false };
  }
  return { text: JSON.stringify(value), isNull: false };
}

/** Format byte size into human-readable units. */
export function formatHumanBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** Summary status line beside SQL console buttons. */
export function formatSqlSummary(
  busy: boolean,
  queryResult: DbQueryResult | null,
  execResult: DbExecResult | null,
): string {
  if (busy) return "Running…";
  if (queryResult) {
    const n = queryResult.rows.length;
    return n === 1 ? "1 row" : `${n} rows`;
  }
  if (execResult) {
    if (execResult.changes > 0 && execResult.last_insert_rowid > 0) {
      return `${execResult.changes} changed, rowid ${execResult.last_insert_rowid}`;
    }
    return `${execResult.changes} changed`;
  }
  return "";
}
