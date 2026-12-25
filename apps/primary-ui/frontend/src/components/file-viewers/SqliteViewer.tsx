import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, X } from "lucide-react";

import { Button, CodeEditor, cn } from "@design-system/ui";

import { formatRowCount } from "../../lib/database";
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
  cellInput,
  cellSql,
  cellText,
  coerceSqlInput,
  findRow,
  isCut,
  PAGE_SIZE,
  pageSql,
  quoteIdent,
  readCell,
  rowKey,
  updateSql,
  type EditingCellState,
  type InsertDraft,
  type SqliteCell,
  type SqlitePage,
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
  // The first row of every page up to this one. A page that the server cut ends early, and the next
  // one goes on from there.
  const [pageStarts, setPageStarts] = useState([0]);
  const pageStart = pageStarts[pageStarts.length - 1];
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
      setPageStarts([0]);
      setSqlText(`SELECT * FROM ${quoteIdent(first)} LIMIT 50;`);
    }
  }, [tables, selectedTable]);

  useEffect(() => {
    setPageStarts([0]);
    setEditingCell(null);
    setShowInsert(false);
    setMutationError(null);
  }, [activeTableInfo?.name, path, source]);

  const canUseRowid = activeTableInfo?.kind === "table";

  const rowsQuery = useQuery({
    queryKey: ["files", "sqlite-rows", source ?? "", path, activeTableInfo?.name ?? "", pageStart],
    enabled: Boolean(activeTableInfo) && mode !== "raw" && activeTab === "data",
    retry: false,
    queryFn: async ({ signal }): Promise<SqlitePage> => {
      if (!activeTableInfo) return { columns: [], rows: [], hasRowid: false, keyColumns: [] };
      const { name, kind } = activeTableInfo;
      const keyColumns = activeTableInfo.columns.filter((c) => c.pk).map((c) => c.name);
      // `activeTableInfo.columns` leaves out the generated ones.
      const { columns } = await sqliteQuery(
        source,
        path,
        `SELECT * FROM ${quoteIdent(name)} LIMIT 0`,
        [],
        signal,
      );
      const readPage = async (hasRowid: boolean) => {
        const sql = pageSql(name, columns, { isView: kind === "view", hasRowid, keyColumns });
        const res = await sqliteQuery(source, path, sql, [PAGE_SIZE, pageStart], signal);
        return { ...res, rows: res.rows.map((row) => row.map(readCell)), hasRowid, keyColumns };
      };
      if (canUseRowid) {
        try {
          return await readPage(true);
        } catch {
          // WITHOUT ROWID tables reject `rowid`; fall back to the columns alone.
        }
      }
      return readPage(false);
    },
  });

  // Reads all of a cut cell that was clicked, and opens its field with that. The effect above gives
  // the click up when the table, the file or the machine changes.
  useEffect(() => {
    if (!activeTableInfo || !editingCell || editingCell.value !== undefined) return;
    const { key, colName } = editingCell;
    const focused = document.activeElement;
    const reading = new AbortController();
    // A click can be given up in an update that is not rendered yet, and so has not aborted the read.
    const answer = (next: EditingCellState | null) =>
      setEditingCell((current) => (current === editingCell ? next : current));
    const sql = cellSql(activeTableInfo.name, colName, key);
    sqliteQuery(source, path, sql, key.params, reading.signal)
      .then(({ rows: [row] }) => {
        if (!row) throw new Error("This row was not found. Refresh the table and try again.");
        const cell = readCell(row[0]);
        if (cell.type === "blob") {
          throw new Error("This cell now holds binary data, which cannot be edited here.");
        }
        // Somebody who went on to another field in the meantime keeps typing there.
        const autoFocus = document.activeElement === focused;
        answer({ key, colName, cell, ...cellInput(cell), autoFocus });
      })
      .catch((err) => {
        if (reading.signal.aborted) return;
        answer(null);
        setMutationError(err instanceof Error ? err.message : "Could not read cell.");
      });
    return () => reading.abort();
  }, [editingCell]);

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

  function startCellEdit(rowIndex: number, colName: string, cell: SqliteCell) {
    if (!rowsQuery.data) return;
    const key = rowKey(rowsQuery.data, rowsQuery.data.rows[rowIndex]);
    if (!key) {
      setMutationError("Cannot edit a table without rowid or primary key.");
      return;
    }
    if (!isCut(cell)) {
      setEditingCell({ key, colName, cell, ...cellInput(cell), autoFocus: true });
      return;
    }
    setMutationError(null);
    setMutationNotice(null);
    setEditingCell({ key, colName, cell, value: undefined, isNull: false, autoFocus: false });
  }

  async function commitCellEdit() {
    if (!activeTableInfo || editingCell?.value === undefined || mutationBusy) return;
    const { colName, value, isNull } = editingCell;
    const colInfo = activeTableInfo.columns.find((c) => c.name === colName);
    const text = isNull ? null : value;
    const update = updateSql(activeTableInfo.name, editingCell, text, colInfo?.decl_type ?? "");

    setMutationError(null);
    setMutationNotice(null);
    if (!update) {
      setEditingCell(null);
      return;
    }
    setMutationBusy(true);
    try {
      const res = await sqliteExec(source, path, update.sql, update.params);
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
    const key = rowKey(rowsQuery.data, rowsQuery.data.rows[rowIndex]);
    setMutationBusy(true);
    setMutationError(null);
    setMutationNotice(null);
    try {
      if (!key) throw new Error("Cannot delete from a table without rowid or primary key.");
      const sql = `DELETE FROM ${quoteIdent(activeTableInfo.name)} WHERE ${key.where}`;
      const res = await sqliteExec(source, path, sql, key.params);
      // SQLite may give the rowid of this row to the next one that is inserted.
      const deleted = JSON.stringify(key);
      setEditingCell((current) => (JSON.stringify(current?.key) === deleted ? null : current));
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
  // Not kept from the click: rows move when another is deleted or the page is turned.
  const editingRowIndex =
    editingCell && rowsQuery.data ? findRow(rowsQuery.data, editingCell.key) : -1;
  const searchLower = search.trim().toLowerCase();
  const visibleRowIndices = rawRows
    .map((_, i) => i)
    .filter((ri) => {
      if (!searchLower) return true;
      const cells = hasRowid ? rawRows[ri].slice(1) : rawRows[ri];
      return cells.some((c) => cellText(c).toLowerCase().includes(searchLower));
    });

  const cutPage = rowsQuery.data?.truncated ? rowsQuery.data : null;
  const nextPageStart = pageStart + (cutPage ? cutPage.rows.length : PAGE_SIZE);
  // The count is from when the tables were listed, and a cut page has rows after it in any case.
  const rowsAfter = Math.max((activeTableInfo?.rows ?? 0) - nextPageStart, cutPage ? 1 : 0);
  const totalPages = pageStarts.length + Math.ceil(rowsAfter / PAGE_SIZE);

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
          page={pageStarts.length - 1}
          totalPages={totalPages}
          cutNote={cutPage && formatRowCount(cutPage)}
          onPrevPage={() =>
            setPageStarts((starts) => (starts.length > 1 ? starts.slice(0, -1) : starts))
          }
          onNextPage={() => {
            // Only the rows of this page say where the next one starts. The button is not disabled
            // while they load, because a disabled one is another element, which loses the focus.
            if (!rowsQuery.isPending) setPageStarts((starts) => [...starts, nextPageStart]);
          }}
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
            editingRowIndex={editingRowIndex}
            mutationBusy={mutationBusy}
            onStartCellEdit={startCellEdit}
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
