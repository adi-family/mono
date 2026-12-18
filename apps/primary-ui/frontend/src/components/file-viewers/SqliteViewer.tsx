import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, X } from "lucide-react";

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
import {
  coerceSqlInput,
  formatCell,
  PAGE_SIZE,
  quoteIdent,
  type EditingCellState,
  type InsertDraft,
  type SqliteTab,
} from "./sqlite/sqlite-utils";
import { SqliteDataTable } from "./sqlite/SqliteDataTable";
import { SqliteInsertRowPanel } from "./sqlite/SqliteInsertRowPanel";
import { SqliteQueryPanel } from "./sqlite/SqliteQueryPanel";
import { SqliteTableSidebar } from "./sqlite/SqliteTableSidebar";
import { SqliteToolbar } from "./sqlite/SqliteToolbar";

interface SqliteViewerProps {
  source: string | undefined;
  path: string;
  mode: FileViewMode;
}

export function SqliteViewer({ source, path, mode }: SqliteViewerProps) {
  const queryClient = useQueryClient();
  const [selectedTable, setSelectedTable] = useState<string>("");
  const [activeTab, setActiveTab] = useState<SqliteTab>("data");
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState("");

  // Inline cell edit state
  const [editingCell, setEditingCell] = useState<EditingCellState | null>(null);
  const [mutationBusy, setMutationBusy] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [mutationNotice, setMutationNotice] = useState<string | null>(null);

  // Insert row form state
  const [showInsert, setShowInsert] = useState(false);
  const [insertDraft, setInsertDraft] = useState<InsertDraft>({});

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
    const initial: InsertDraft = {};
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
      <SqliteTableSidebar
        tables={tables}
        activeTableName={activeTableInfo?.name}
        onSelectTable={(tableName) => {
          setSelectedTable(tableName);
          setSqlText(`SELECT * FROM ${quoteIdent(tableName)} LIMIT 50;`);
        }}
        onRefresh={() => void refreshAll()}
      />

      {/* Main pane */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <SqliteToolbar
          activeTab={activeTab}
          onSelectTab={setActiveTab}
          activeTableInfo={activeTableInfo}
          isInteractive={isInteractive}
          onStartInsertRow={startInsertRow}
          search={search}
          onSearchChange={setSearch}
          page={page}
          totalPages={totalPages}
          onPrevPage={() => setPage((p) => Math.max(0, p - 1))}
          onNextPage={() => setPage((p) => p + 1)}
        />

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
          <SqliteInsertRowPanel
            tableInfo={activeTableInfo}
            insertDraft={insertDraft}
            onChangeDraft={setInsertDraft}
            mutationBusy={mutationBusy}
            onCommit={() => void commitInsertRow()}
            onClose={() => setShowInsert(false)}
          />
        )}

        {/* Tab content */}
        {activeTab === "data" && (
          <SqliteDataTable
            activeTableInfo={activeTableInfo}
            isPending={rowsQuery.isPending}
            errorMessage={rowsQuery.isError ? rowsQuery.error.message : null}
            displayColumns={displayColumns}
            rawRows={rawRows}
            visibleRowIndices={visibleRowIndices}
            hasRowid={hasRowid}
            isInteractive={isInteractive}
            editingCell={editingCell}
            mutationBusy={mutationBusy}
            onEditCellChange={setEditingCell}
            onCommitCellEdit={() => void commitCellEdit()}
            onDeleteRow={(ri) => void deleteRow(ri)}
          />
        )}

        {activeTab === "sql" && (
          <SqliteQueryPanel
            sqlText={sqlText}
            onSqlTextChange={setSqlText}
            sqlBusy={sqlBusy}
            sqlError={sqlError}
            sqlQueryResult={sqlQueryResult}
            sqlExecResult={sqlExecResult}
            isInteractive={isInteractive}
            onRunSql={(write) => void runSql(write)}
          />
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
