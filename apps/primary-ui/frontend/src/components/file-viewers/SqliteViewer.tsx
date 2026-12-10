import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Database,
  FileCode2,
  KeyRound,
  LoaderCircle,
  Play,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Terminal,
  Trash2,
  X,
} from "lucide-react";

import { Button, CodeEditor, cn } from "@design-system/ui";

import {
  fsSqliteSchemaKey,
  fsSqliteTablesKey,
  sqliteExec,
  sqliteQuery,
  sqliteSchema,
  sqliteTables,
  type DbExecResult,
  type DbQueryResult,
  type DbTableDto,
  type FileViewMode,
} from "../../lib/files";

interface SqliteViewerProps {
  source: string | undefined;
  path: string;
  mode: FileViewMode;
}

const PAGE_SIZE = 100;

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** Coerce user-typed string into a SQLite JSON bind value based on column affinity. */
function coerceSqlInput(raw: string, isNull: boolean, declType: string): unknown {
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

export function SqliteViewer({ source, path, mode }: SqliteViewerProps) {
  const queryClient = useQueryClient();
  const [selectedTable, setSelectedTable] = useState<string>("");
  const [activeTab, setActiveTab] = useState<"data" | "sql" | "schema">("data");
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState("");

  // Inline cell edit state
  const [editingCell, setEditingCell] = useState<{
    rowIndex: number;
    colName: string;
    value: string;
    isNull: boolean;
  } | null>(null);
  const [mutationBusy, setMutationBusy] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [mutationNotice, setMutationNotice] = useState<string | null>(null);

  // Insert row form state
  const [showInsert, setShowInsert] = useState(false);
  const [insertDraft, setInsertDraft] = useState<
    Record<string, { value: string; isNull: boolean }>
  >({});

  // SQL console state
  const [sqlText, setSqlText] = useState("");
  const [sqlBusy, setSqlBusy] = useState(false);
  const [sqlError, setSqlError] = useState<string | null>(null);
  const [sqlQueryResult, setSqlQueryResult] = useState<DbQueryResult | null>(null);
  const [sqlExecResult, setSqlExecResult] = useState<DbExecResult | null>(null);

  const isInteractive = mode === "interactive";

  const tablesQuery = useQuery({
    queryKey: fsSqliteTablesKey(source, path),
    queryFn: ({ signal }) => sqliteTables(source, path, signal),
    retry: false,
  });

  const fullSchemaQuery = useQuery({
    queryKey: fsSqliteSchemaKey(source, path),
    queryFn: ({ signal }) => sqliteSchema(source, path, undefined, signal),
    enabled: mode === "raw" || activeTab === "schema",
    retry: false,
  });

  const tables = tablesQuery.data?.tables ?? [];
  const activeTableInfo: DbTableDto | undefined = useMemo(() => {
    if (!tables.length) return undefined;
    return tables.find((t) => t.name === selectedTable) ?? tables[0];
  }, [tables, selectedTable]);

  useEffect(() => {
    if (tables.length > 0 && !tables.some((t) => t.name === selectedTable)) {
      const first = tables[0].name;
      setSelectedTable(first);
      setPage(0);
      setSqlText(`SELECT * FROM ${quoteIdent(first)} LIMIT 50;`);
    }
  }, [tables, selectedTable]);

  useEffect(() => {
    setPage(0);
    setEditingCell(null);
    setShowInsert(false);
    setMutationError(null);
  }, [activeTableInfo?.name, path]);

  const canUseRowid = activeTableInfo?.kind === "table";

  const rowsQuery = useQuery({
    queryKey: ["files", "sqlite-rows", source ?? "", path, activeTableInfo?.name ?? "", page],
    enabled: Boolean(activeTableInfo) && mode !== "raw" && activeTab === "data",
    retry: false,
    queryFn: async ({ signal }) => {
      if (!activeTableInfo) return { columns: [], rows: [], hasRowid: false };
      const tbl = quoteIdent(activeTableInfo.name);
      const offset = page * PAGE_SIZE;
      if (canUseRowid) {
        try {
          const res = await sqliteQuery(
            source,
            path,
            `SELECT rowid AS __adi_rowid__, * FROM ${tbl} LIMIT ?1 OFFSET ?2`,
            [PAGE_SIZE, offset],
            signal,
          );
          return { ...res, hasRowid: true };
        } catch {
          // WITHOUT ROWID tables reject `rowid`; fall back to plain SELECT *.
        }
      }
      const res = await sqliteQuery(
        source,
        path,
        `SELECT * FROM ${tbl} LIMIT ?1 OFFSET ?2`,
        [PAGE_SIZE, offset],
        signal,
      );
      return { ...res, hasRowid: false };
    },
  });

  const tableSchemaQuery = useQuery({
    queryKey: fsSqliteSchemaKey(source, path, activeTableInfo?.name),
    queryFn: ({ signal }) => sqliteSchema(source, path, activeTableInfo?.name, signal),
    enabled: activeTab === "schema" && Boolean(activeTableInfo),
    retry: false,
  });

  async function refreshAll() {
    await queryClient.invalidateQueries({ queryKey: fsSqliteTablesKey(source, path) });
    await queryClient.invalidateQueries({
      queryKey: ["files", "sqlite-rows", source ?? "", path],
    });
    await queryClient.invalidateQueries({
      queryKey: ["files", "sqlite-schema", source ?? "", path],
    });
  }

  function startInsertRow() {
    if (!activeTableInfo) return;
    const initial: Record<string, { value: string; isNull: boolean }> = {};
    for (const col of activeTableInfo.columns) {
      initial[col.name] = { value: "", isNull: !col.notnull };
    }
    setInsertDraft(initial);
    setShowInsert(true);
    setMutationError(null);
  }

  async function commitInsertRow() {
    if (!activeTableInfo || mutationBusy) return;
    setMutationBusy(true);
    setMutationError(null);
    setMutationNotice(null);
    try {
      const cols: string[] = [];
      const placeholders: string[] = [];
      const params: unknown[] = [];
      for (const col of activeTableInfo.columns) {
        const entry = insertDraft[col.name];
        if (!entry) continue;
        // Skip auto-increment integer PK if left empty/null so SQLite assigns it.
        if (
          col.pk &&
          entry.value.trim() === "" &&
          (entry.isNull || col.decl_type.toUpperCase().includes("INT"))
        ) {
          continue;
        }
        cols.push(quoteIdent(col.name));
        params.push(coerceSqlInput(entry.value, entry.isNull, col.decl_type));
        placeholders.push(`?${params.length}`);
      }
      const sql =
        cols.length === 0
          ? `INSERT INTO ${quoteIdent(activeTableInfo.name)} DEFAULT VALUES`
          : `INSERT INTO ${quoteIdent(activeTableInfo.name)} (${cols.join(", ")}) VALUES (${placeholders.join(", ")})`;
      const res = await sqliteExec(source, path, sql, params);
      setShowInsert(false);
      setMutationNotice(`Inserted row (rowid ${res.last_insert_rowid}).`);
      await refreshAll();
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : "Could not insert row.");
    } finally {
      setMutationBusy(false);
    }
  }

  async function commitCellEdit() {
    if (!activeTableInfo || !editingCell || !rowsQuery.data || mutationBusy) return;
    const { rowIndex, colName, value, isNull } = editingCell;
    const row = rowsQuery.data.rows[rowIndex];
    const hasRowid = rowsQuery.data.hasRowid;
    const colInfo = activeTableInfo.columns.find((c) => c.name === colName);
    const coerced = coerceSqlInput(value, isNull, colInfo?.decl_type ?? "");

    setMutationBusy(true);
    setMutationError(null);
    setMutationNotice(null);
    try {
      let sql: string;
      let params: unknown[];
      if (hasRowid) {
        const rowid = row[0];
        sql = `UPDATE ${quoteIdent(activeTableInfo.name)} SET ${quoteIdent(colName)} = ?1 WHERE rowid = ?2`;
        params = [coerced, rowid];
      } else {
        const pkCols = activeTableInfo.columns.filter((c) => c.pk);
        if (pkCols.length === 0) {
          throw new Error("Cannot edit a table without rowid or primary key.");
        }
        const whereParts: string[] = [];
        params = [coerced];
        for (const pk of pkCols) {
          const idx = rowsQuery.data.columns.indexOf(pk.name);
          params.push(row[idx]);
          whereParts.push(`${quoteIdent(pk.name)} = ?${params.length}`);
        }
        sql = `UPDATE ${quoteIdent(activeTableInfo.name)} SET ${quoteIdent(colName)} = ?1 WHERE ${whereParts.join(" AND ")}`;
      }
      const res = await sqliteExec(source, path, sql, params);
      setEditingCell(null);
      setMutationNotice(`Updated ${res.changes} row${res.changes === 1 ? "" : "s"}.`);
      await refreshAll();
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : "Could not update cell.");
    } finally {
      setMutationBusy(false);
    }
  }

  async function deleteRow(rowIndex: number) {
    if (!activeTableInfo || !rowsQuery.data || mutationBusy) return;
    const row = rowsQuery.data.rows[rowIndex];
    const hasRowid = rowsQuery.data.hasRowid;
    setMutationBusy(true);
    setMutationError(null);
    setMutationNotice(null);
    try {
      let sql: string;
      let params: unknown[];
      if (hasRowid) {
        sql = `DELETE FROM ${quoteIdent(activeTableInfo.name)} WHERE rowid = ?1`;
        params = [row[0]];
      } else {
        const pkCols = activeTableInfo.columns.filter((c) => c.pk);
        if (pkCols.length === 0) {
          throw new Error("Cannot delete from a table without rowid or primary key.");
        }
        const whereParts: string[] = [];
        params = [];
        for (const pk of pkCols) {
          const idx = rowsQuery.data.columns.indexOf(pk.name);
          params.push(row[idx]);
          whereParts.push(`${quoteIdent(pk.name)} = ?${params.length}`);
        }
        sql = `DELETE FROM ${quoteIdent(activeTableInfo.name)} WHERE ${whereParts.join(" AND ")}`;
      }
      const res = await sqliteExec(source, path, sql, params);
      setMutationNotice(`Deleted ${res.changes} row${res.changes === 1 ? "" : "s"}.`);
      await refreshAll();
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : "Could not delete row.");
    } finally {
      setMutationBusy(false);
    }
  }

  async function runSql(write: boolean) {
    if (!sqlText.trim() || sqlBusy) return;
    setSqlBusy(true);
    setSqlError(null);
    setSqlQueryResult(null);
    setSqlExecResult(null);
    try {
      if (write) {
        const res = await sqliteExec(source, path, sqlText);
        setSqlExecResult(res);
        await refreshAll();
      } else {
        const res = await sqliteQuery(source, path, sqlText);
        setSqlQueryResult(res);
      }
    } catch (err) {
      setSqlError(err instanceof Error ? err.message : "SQL failed.");
    } finally {
      setSqlBusy(false);
    }
  }

  // Raw mode: read-only SQLite DDL schema dump.
  if (mode === "raw") {
    if (fullSchemaQuery.isPending) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <p className="text-muted-foreground flex items-center gap-2 text-sm">
            <LoaderCircle className="size-4 motion-safe:animate-spin" />
            Reading SQLite schema…
          </p>
        </div>
      );
    }
    if (fullSchemaQuery.isError) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <p role="alert" className="text-destructive text-sm">
            {fullSchemaQuery.error.message}
          </p>
        </div>
      );
    }
    return (
      <div data-slot="sqlite-raw" className="flex min-h-0 flex-1 flex-col">
        <div className="bg-muted/30 text-muted-foreground border-b px-4 py-1.5 text-xs">
          SQLite binary file — showing read-only DDL schema dump. Switch to{" "}
          <span className="text-foreground font-medium">Interactive</span> to edit tables &amp; run
          SQL.
        </div>
        <div className="flex min-h-0 flex-1 flex-col">
          <CodeEditor
            value={fullSchemaQuery.data?.schema || "-- Empty SQLite database"}
            onValueChange={() => {}}
            readOnly
            language="plain"
            label={path}
            aria-label={`SQLite DDL schema for ${path}`}
            className="h-full max-h-none flex-1 resize-none rounded-none border-0 focus-within:ring-0"
            style={{ height: undefined }}
          />
        </div>
      </div>
    );
  }

  if (tablesQuery.isPending) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
          <LoaderCircle className="size-4 motion-safe:animate-spin" />
          Opening SQLite database…
        </p>
      </div>
    );
  }

  if (tablesQuery.isError) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p role="alert" className="text-destructive max-w-md text-sm">
          {tablesQuery.error.message}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void tablesQuery.refetch()}
        >
          Retry
        </Button>
      </div>
    );
  }

  const rawColumns = rowsQuery.data?.columns ?? [];
  const hasRowid = rowsQuery.data?.hasRowid ?? false;
  const displayColumns = hasRowid ? rawColumns.slice(1) : rawColumns;
  const rawRows = rowsQuery.data?.rows ?? [];
  const searchLower = search.trim().toLowerCase();
  const visibleRowIndices = rawRows
    .map((_, i) => i)
    .filter((ri) => {
      if (!searchLower) return true;
      const cells = hasRowid ? rawRows[ri].slice(1) : rawRows[ri];
      return cells.some((c) => formatCell(c).toLowerCase().includes(searchLower));
    });

  const totalRows = activeTableInfo?.rows ?? 0;
  const totalPages = Math.max(1, Math.ceil(totalRows / PAGE_SIZE));

  return (
    <div data-slot="sqlite-viewer" className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left table list */}
      <aside className="bg-muted/20 flex w-52 shrink-0 flex-col border-r">
        <div className="flex items-center justify-between border-b px-3 py-2">
          <span className="text-muted-foreground flex items-center gap-1.5 text-[11px] font-semibold tracking-wider uppercase">
            <Database className="size-3.5" />
            Tables ({tables.length})
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6"
            onClick={() => void refreshAll()}
            title="Refresh tables"
            aria-label="Refresh tables"
          >
            <RefreshCw className="size-3" />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {tables.length === 0 ? (
            <p className="text-muted-foreground px-2 py-4 text-xs">
              No tables yet. Use the SQL tab to create one.
            </p>
          ) : (
            <ul className="space-y-0.5">
              {tables.map((t) => {
                const active = activeTableInfo?.name === t.name;
                return (
                  <li key={t.name}>
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedTable(t.name);
                        setSqlText(`SELECT * FROM ${quoteIdent(t.name)} LIMIT 50;`);
                      }}
                      className={cn(
                        "flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                        active
                          ? "bg-accent text-foreground font-medium"
                          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5 truncate font-mono">
                        <Table2 className="size-3.5 shrink-0" />
                        <span className="truncate">{t.name}</span>
                      </span>
                      <span className="text-muted-foreground shrink-0 text-[11px] tabular-nums">
                        {t.rows}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      {/* Main pane */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Sub-header tabs */}
        <div className="bg-muted/30 flex flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs">
          <div className="bg-muted flex items-center rounded-md p-0.5">
            <button
              type="button"
              onClick={() => setActiveTab("data")}
              className={cn(
                "inline-flex items-center gap-1 rounded px-2.5 py-1 transition-colors",
                activeTab === "data"
                  ? "bg-background text-foreground font-medium shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Table2 className="size-3.5" />
              Data
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("sql")}
              className={cn(
                "inline-flex items-center gap-1 rounded px-2.5 py-1 transition-colors",
                activeTab === "sql"
                  ? "bg-background text-foreground font-medium shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Terminal className="size-3.5" />
              SQL
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("schema")}
              className={cn(
                "inline-flex items-center gap-1 rounded px-2.5 py-1 transition-colors",
                activeTab === "schema"
                  ? "bg-background text-foreground font-medium shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <FileCode2 className="size-3.5" />
              Schema
            </button>
          </div>

          {activeTab === "data" && activeTableInfo && (
            <>
              {isInteractive && activeTableInfo.kind === "table" && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 px-2 text-xs"
                  onClick={startInsertRow}
                >
                  <Plus className="size-3.5" />
                  Add Row
                </Button>
              )}
              <div className="border-input bg-background ml-auto flex items-center gap-1.5 rounded border px-2 py-1">
                <Search className="text-muted-foreground size-3.5" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter page…"
                  aria-label="Filter rows"
                  data-no-file-undo="true"
                  className="w-32 bg-transparent text-xs outline-none sm:w-44"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    className="text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
              <div className="flex items-center gap-1 tabular-nums">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6"
                  disabled={page === 0}
                  disabledReason="Already on the first page."
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  aria-label="Previous page"
                >
                  <ChevronLeft className="size-3.5" />
                </Button>
                <span className="text-muted-foreground text-[11px]">
                  {page + 1} / {totalPages}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6"
                  disabled={page + 1 >= totalPages}
                  disabledReason="Already on the last page."
                  onClick={() => setPage((p) => p + 1)}
                  aria-label="Next page"
                >
                  <ChevronRight className="size-3.5" />
                </Button>
              </div>
            </>
          )}
        </div>

        {/* Status / error banner */}
        {(mutationError || mutationNotice) && (
          <div
            className={cn(
              "flex items-center justify-between border-b px-3 py-1.5 text-xs",
              mutationError ? "bg-destructive/10 text-destructive" : "bg-muted/40 text-foreground",
            )}
          >
            <span>{mutationError ?? mutationNotice}</span>
            <button
              type="button"
              onClick={() => {
                setMutationError(null);
                setMutationNotice(null);
              }}
              className="opacity-70 hover:opacity-100"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}

        {/* Insert row panel */}
        {activeTab === "data" && showInsert && activeTableInfo && isInteractive && (
          <div className="bg-muted/25 border-b p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold">
                Insert into <code className="font-mono">{activeTableInfo.name}</code>
              </span>
              <button
                type="button"
                onClick={() => setShowInsert(false)}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {activeTableInfo.columns.map((col) => {
                const draft = insertDraft[col.name] ?? { value: "", isNull: !col.notnull };
                return (
                  <label key={col.name} className="space-y-1 text-xs">
                    <span className="flex items-center justify-between gap-1 font-mono text-[11px]">
                      <span className="flex items-center gap-1 font-medium">
                        {col.pk && <KeyRound className="text-warning size-3" />}
                        {col.name}
                        <span className="text-muted-foreground font-normal">
                          {col.decl_type || "ANY"}
                        </span>
                      </span>
                      {!col.notnull && (
                        <button
                          type="button"
                          onClick={() =>
                            setInsertDraft((prev) => ({
                              ...prev,
                              [col.name]: { ...draft, isNull: !draft.isNull },
                            }))
                          }
                          className={cn(
                            "rounded px-1 text-[10px]",
                            draft.isNull
                              ? "bg-primary/15 text-primary font-medium"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          NULL
                        </button>
                      )}
                    </span>
                    <input
                      type="text"
                      disabled={draft.isNull}
                      value={draft.isNull ? "" : draft.value}
                      placeholder={
                        draft.isNull
                          ? "NULL"
                          : col.pk
                            ? "auto (leave blank)"
                            : col.decl_type || "value"
                      }
                      onChange={(e) =>
                        setInsertDraft((prev) => ({
                          ...prev,
                          [col.name]: { value: e.target.value, isNull: false },
                        }))
                      }
                      className="border-input bg-background w-full rounded border px-2 py-1 font-mono text-xs outline-none disabled:opacity-50"
                    />
                  </label>
                );
              })}
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 text-xs"
                onClick={() => setShowInsert(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                className="h-7 text-xs"
                disabled={mutationBusy}
                disabledReason="Inserting row…"
                onClick={() => void commitInsertRow()}
              >
                {mutationBusy ? (
                  <LoaderCircle className="size-3.5 animate-spin" />
                ) : (
                  <Check className="size-3.5" />
                )}
                Insert Row
              </Button>
            </div>
          </div>
        )}

        {/* Tab content */}
        {activeTab === "data" && (
          <div className="min-h-0 flex-1 overflow-auto">
            {!activeTableInfo ? (
              <div className="text-muted-foreground flex h-full items-center justify-center p-6 text-xs">
                Select or create a table to inspect its rows.
              </div>
            ) : rowsQuery.isPending ? (
              <div className="text-muted-foreground flex h-full items-center justify-center gap-2 p-6 text-xs">
                <LoaderCircle className="size-4 motion-safe:animate-spin" />
                Loading rows…
              </div>
            ) : rowsQuery.isError ? (
              <div className="text-destructive p-4 text-xs">{rowsQuery.error.message}</div>
            ) : (
              <table className="w-full border-collapse text-xs">
                <thead className="bg-muted/60 sticky top-0 z-10">
                  <tr>
                    {displayColumns.map((colName) => {
                      const colMeta = activeTableInfo.columns.find((c) => c.name === colName);
                      return (
                        <th
                          key={colName}
                          className="border-border border-r border-b px-3 py-2 text-left font-mono text-[11px] font-medium whitespace-nowrap"
                        >
                          <span className="inline-flex items-center gap-1">
                            {colMeta && colMeta.pk && <KeyRound className="text-warning size-3" />}
                            {colName}
                            {colMeta?.decl_type && (
                              <span className="text-muted-foreground font-normal">
                                {colMeta.decl_type}
                              </span>
                            )}
                          </span>
                        </th>
                      );
                    })}
                    {isInteractive && activeTableInfo.kind === "table" && (
                      <th className="border-border w-10 border-b px-2 py-2" />
                    )}
                  </tr>
                </thead>
                <tbody className="divide-border/60 divide-y">
                  {visibleRowIndices.length === 0 ? (
                    <tr>
                      <td
                        colSpan={displayColumns.length + 1}
                        className="text-muted-foreground px-4 py-8 text-center text-xs"
                      >
                        No rows to display.
                      </td>
                    </tr>
                  ) : (
                    visibleRowIndices.map((ri) => {
                      const row = rawRows[ri];
                      const cells = hasRowid ? row.slice(1) : row;
                      return (
                        <tr key={ri} className="hover:bg-accent/40 group transition-colors">
                          {cells.map((cell, ci) => {
                            const colName = displayColumns[ci];
                            const isEditing =
                              editingCell?.rowIndex === ri && editingCell?.colName === colName;
                            const isNullVal = cell === null || cell === undefined;
                            return (
                              <td
                                key={colName}
                                className={cn(
                                  "border-border/60 max-w-xs border-r px-3 py-1.5 font-mono text-xs",
                                  isInteractive &&
                                    activeTableInfo.kind === "table" &&
                                    "cursor-pointer",
                                )}
                                onClick={() => {
                                  if (
                                    !isInteractive ||
                                    activeTableInfo.kind !== "table" ||
                                    isEditing
                                  ) {
                                    return;
                                  }
                                  setEditingCell({
                                    rowIndex: ri,
                                    colName,
                                    value: isNullVal ? "" : formatCell(cell),
                                    isNull: isNullVal,
                                  });
                                }}
                              >
                                {isEditing ? (
                                  <div className="flex items-center gap-1">
                                    <input
                                      type="text"
                                      autoFocus
                                      disabled={editingCell.isNull}
                                      value={editingCell.isNull ? "" : editingCell.value}
                                      placeholder={editingCell.isNull ? "NULL" : ""}
                                      onChange={(e) =>
                                        setEditingCell({
                                          ...editingCell,
                                          value: e.target.value,
                                          isNull: false,
                                        })
                                      }
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") void commitCellEdit();
                                        if (e.key === "Escape") setEditingCell(null);
                                      }}
                                      className="border-primary bg-background min-w-[80px] flex-1 rounded border px-1.5 py-0.5 text-xs outline-none"
                                    />
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setEditingCell({
                                          ...editingCell,
                                          isNull: !editingCell.isNull,
                                        });
                                      }}
                                      className={cn(
                                        "rounded px-1 py-0.5 text-[10px]",
                                        editingCell.isNull
                                          ? "bg-primary/20 text-primary font-medium"
                                          : "bg-muted text-muted-foreground",
                                      )}
                                      title="Toggle NULL"
                                    >
                                      NULL
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void commitCellEdit();
                                      }}
                                      className="text-primary hover:opacity-80"
                                      aria-label="Save cell"
                                    >
                                      <Check className="size-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setEditingCell(null);
                                      }}
                                      className="text-muted-foreground hover:text-foreground"
                                      aria-label="Cancel edit"
                                    >
                                      <X className="size-3.5" />
                                    </button>
                                  </div>
                                ) : (
                                  <span
                                    className={cn(
                                      "block truncate",
                                      isNullVal && "text-muted-foreground/70 italic",
                                    )}
                                    title={formatCell(cell)}
                                  >
                                    {formatCell(cell)}
                                  </span>
                                )}
                              </td>
                            );
                          })}
                          {isInteractive && activeTableInfo.kind === "table" && (
                            <td className="px-2 py-1 text-right">
                              <button
                                type="button"
                                disabled={mutationBusy}
                                onClick={() => void deleteRow(ri)}
                                className="text-muted-foreground hover:text-destructive opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
                                title="Delete row"
                                aria-label="Delete row"
                              >
                                <Trash2 className="size-3.5" />
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            )}
          </div>
        )}

        {activeTab === "sql" && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex flex-col gap-2 border-b p-3">
              <textarea
                value={sqlText}
                onChange={(e) => setSqlText(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    void runSql(false);
                  }
                }}
                rows={4}
                placeholder="SELECT * FROM …"
                aria-label="SQL statement"
                className="border-input bg-background focus:border-ring w-full rounded-md border p-2.5 font-mono text-xs outline-none"
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="h-7 gap-1.5 text-xs"
                  disabled={sqlBusy || !sqlText.trim()}
                  disabledReason={sqlBusy ? "Running SQL…" : "Enter a SQL query first."}
                  onClick={() => void runSql(false)}
                >
                  {sqlBusy ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : (
                    <Play className="size-3.5" />
                  )}
                  Run Query (Read-only)
                </Button>
                {isInteractive && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-7 gap-1.5 text-xs"
                    disabled={sqlBusy || !sqlText.trim()}
                    disabledReason={sqlBusy ? "Running SQL…" : "Enter a SQL statement first."}
                    onClick={() => void runSql(true)}
                  >
                    <Code2 className="size-3.5" />
                    Execute (Write / DDL)
                  </Button>
                )}
                <span className="text-muted-foreground ml-auto text-[11px]">
                  Cmd/Ctrl+Enter runs read-only query
                </span>
              </div>
              {sqlError && (
                <p role="alert" className="text-destructive text-xs">
                  {sqlError}
                </p>
              )}
              {sqlExecResult && (
                <p className="text-xs font-medium">
                  Executed successfully — {sqlExecResult.changes} row
                  {sqlExecResult.changes === 1 ? "" : "s"} affected
                  {sqlExecResult.last_insert_rowid > 0
                    ? `, last_insert_rowid: ${sqlExecResult.last_insert_rowid}`
                    : ""}
                  .
                </p>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              {sqlQueryResult && (
                <table className="w-full border-collapse text-xs">
                  <thead className="bg-muted/60 sticky top-0">
                    <tr>
                      {sqlQueryResult.columns.map((c, idx) => (
                        <th
                          key={`${c}-${idx}`}
                          className="border-border border-r border-b px-3 py-1.5 text-left font-mono text-[11px] font-medium"
                        >
                          {c}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-border/60 divide-y">
                    {sqlQueryResult.rows.map((r, ri) => (
                      <tr key={ri} className="hover:bg-accent/40">
                        {r.map((cell, ci) => (
                          <td
                            key={ci}
                            className={cn(
                              "border-border/60 max-w-xs truncate border-r px-3 py-1.5 font-mono text-xs",
                              cell === null && "text-muted-foreground/70 italic",
                            )}
                          >
                            {formatCell(cell)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        )}

        {activeTab === "schema" && (
          <div className="min-h-0 flex-1 overflow-auto p-4">
            <pre className="bg-muted/40 border-border overflow-x-auto rounded-lg border p-4 font-mono text-xs leading-relaxed">
              {tableSchemaQuery.data?.schema ||
                fullSchemaQuery.data?.schema ||
                "-- No DDL statements"}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
