import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Code2,
  Copy,
  Database,
  Eye,
  FileCode2,
  LoaderCircle,
  Play,
  RefreshCw,
  Table2,
  Terminal,
  X,
} from "lucide-react";
import { useSearchParams } from "react-router-dom";

import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CodeEditor,
  Select,
  SettingsSection,
  cn,
} from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import { copyText } from "../../lib/copy-text";
import {
  buildPreviewSql,
  DB_PREVIEW_LIMIT,
  dbListKey,
  dbScopeKey,
  dbScopeLabel,
  dbTablesKey,
  execDbSql,
  fetchDbSchema,
  formatCellValue,
  formatColumnSummary,
  formatHumanBytes,
  formatSqlSummary,
  loadDatabases,
  loadDbTables,
  runDbQuery,
  sortDatabases,
  type DbExecResult,
  type DbQueryResult,
} from "../../lib/database";
import { loadSettingsProjects, settingsProjectsKey } from "../../lib/settings-api";
import { useSettingsSource } from "../../lib/settings-source";
import { LoadProblem } from "./shared";

function DatabaseSection({ source }: { source?: string }) {
  const cache = useQueryClient();
  const [params] = useSearchParams();
  const initialProject = params.get("project")?.trim() || null;
  const machine = source ? sourceName(source) : "this machine";

  const [selectedProject, setSelectedProject] = useState<string | null>(initialProject);
  const [sql, setSql] = useState("");
  const [busyMode, setBusyMode] = useState<"query" | "exec" | "schema" | null>(null);
  const [queryResult, setQueryResult] = useState<DbQueryResult | null>(null);
  const [execResult, setExecResult] = useState<DbExecResult | null>(null);
  const [sqlError, setSqlError] = useState<string | null>(null);
  const [schemaView, setSchemaView] = useState<{ label: string; ddl: string } | null>(null);
  const [copiedSchema, setCopiedSchema] = useState(false);

  useEffect(() => {
    if (!copiedSchema) return;
    const timer = setTimeout(() => setCopiedSchema(false), 2000);
    return () => clearTimeout(timer);
  }, [copiedSchema]);

  const dbQuery = useQuery({
    queryKey: dbListKey(source),
    queryFn: loadDatabases(source),
    refetchInterval: 30_000,
    retry: false,
  });

  const projectsQuery = useQuery({
    queryKey: settingsProjectsKey(source),
    queryFn: loadSettingsProjects(source),
    staleTime: 30_000,
    retry: false,
  });

  const tablesQuery = useQuery({
    queryKey: dbTablesKey(source, selectedProject),
    queryFn: loadDbTables(source, selectedProject),
    retry: false,
  });

  const projects = projectsQuery.data ?? [];
  const databases = useMemo(
    () => sortDatabases(dbQuery.data?.databases ?? []),
    [dbQuery.data?.databases],
  );

  // Scope picker offers global, every existing database scope, and every active project so
  // a user can create tables in a brand-new project scope before any DB file exists.
  const scopeOptions = useMemo(() => {
    const seen = new Set<string>([""]);
    const list: { value: string; label: string }[] = [{ value: "", label: "global" }];
    for (const db of databases) {
      const key = dbScopeKey(db.project);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      list.push({ value: key, label: `${dbScopeLabel(key, projects)} (${key})` });
    }
    for (const p of [...projects].sort((a, b) => a.name.localeCompare(b.name))) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      list.push({ value: p.id, label: `${p.name} (${p.id}) — new` });
    }
    return list;
  }, [databases, projects]);

  function selectScope(nextProject: string | null) {
    const normalized = nextProject?.trim() || null;
    if (normalized === selectedProject) return;
    setSelectedProject(normalized);
    setSchemaView(null);
    setQueryResult(null);
    setExecResult(null);
    setSqlError(null);
  }

  async function refreshScope() {
    await Promise.all([
      cache.invalidateQueries({ queryKey: dbListKey(source) }),
      cache.invalidateQueries({ queryKey: dbTablesKey(source, selectedProject) }),
    ]);
  }

  async function runStatement(write: boolean, overrideSql?: string) {
    const statement = (overrideSql ?? sql).trim();
    if (!statement) return;
    setBusyMode(write ? "exec" : "query");
    setSqlError(null);
    setQueryResult(null);
    setExecResult(null);

    try {
      if (write) {
        const res = await execDbSql(source, selectedProject, statement);
        setExecResult(res);
      } else {
        const res = await runDbQuery(source, selectedProject, statement);
        setQueryResult(res);
      }
      await refreshScope();
    } catch (cause) {
      setSqlError(cause instanceof Error ? cause.message : "SQL statement failed.");
    } finally {
      setBusyMode(null);
    }
  }

  async function openSchema(table: string | null) {
    setBusyMode("schema");
    setSqlError(null);
    try {
      const res = await fetchDbSchema(source, selectedProject, table);
      const label = table ?? dbScopeLabel(selectedProject, projects);
      setSchemaView({
        label,
        ddl: res.schema.trim() || "-- No schema statements in this scope yet.",
      });
    } catch (cause) {
      setSqlError(cause instanceof Error ? cause.message : "Failed to load schema.");
    } finally {
      setBusyMode(null);
    }
  }

  function handlePreviewTable(tableName: string) {
    const previewSql = buildPreviewSql(tableName, DB_PREVIEW_LIMIT);
    setSql(previewSql);
    void runStatement(false, previewSql);
  }

  async function handleCopySchema() {
    if (!schemaView) return;
    const ok = await copyText(schemaView.ddl);
    if (ok) setCopiedSchema(true);
  }

  const activeScopeName = dbScopeLabel(selectedProject, projects);
  const summaryText = formatSqlSummary(
    busyMode === "query" || busyMode === "exec",
    queryResult,
    execResult,
  );
  const isBusy = busyMode !== null;

  return (
    <SettingsSection
      data-slot="settings-database"
      title="Database"
      description="Shared SQLite store scoped globally or per project. Run queries over a read-only connection, or Execute DDL and writes explicitly."
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-56">
            <Select
              aria-label="Database scope"
              options={scopeOptions}
              value={dbScopeKey(selectedProject)}
              onValueChange={(value) => selectScope(value || null)}
            />
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => void refreshScope()}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            Refresh
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        {/* Databases (Scopes) */}
        <Card data-slot="db-scopes-card" className="gap-3 py-4 shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
            <div className="flex items-center gap-2">
              <Database className="text-muted-foreground size-4" aria-hidden="true" />
              <CardTitle className="text-base">Databases</CardTitle>
            </div>
            <span className="text-muted-foreground text-xs">
              {dbQuery.data ? `${databases.length} in store` : "—"}
            </span>
          </CardHeader>
          <CardContent className="px-4">
            {dbQuery.isPending ? (
              <p className="text-muted-foreground flex items-center gap-2 py-4 text-sm">
                <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                Loading databases…
              </p>
            ) : dbQuery.isError && !dbQuery.data ? (
              <LoadProblem subject="databases" machine={machine} query={dbQuery} />
            ) : databases.length === 0 ? (
              <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-6 text-center text-sm">
                No database files on {machine} yet — the first write creates one. Try running a{" "}
                <code className="font-mono">CREATE TABLE</code> below.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full text-left text-sm">
                  <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                    <tr>
                      <th className="px-3 py-2 font-medium">Scope</th>
                      <th className="px-3 py-2 font-medium">Tables</th>
                      <th className="px-3 py-2 font-medium">Size</th>
                      <th className="px-3 py-2 font-medium">Path</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {databases.map((db) => {
                      const key = dbScopeKey(db.project);
                      const isOpen = key === dbScopeKey(selectedProject);
                      const label = dbScopeLabel(db.project, projects);
                      return (
                        <tr
                          key={key || "__global__"}
                          data-slot="db-scope-row"
                          data-scope={key || "global"}
                          className={cn(
                            "transition-colors",
                            isOpen ? "bg-accent/50" : "hover:bg-accent/30",
                          )}
                        >
                          <td className="px-3 py-2">
                            <button
                              type="button"
                              onClick={() => selectScope(db.project ?? null)}
                              className="focus-visible:ring-ring inline-flex cursor-pointer items-center gap-2 rounded font-mono text-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2"
                            >
                              <span>{label}</span>
                              {db.project && label !== db.project && (
                                <span className="text-muted-foreground text-xs font-normal">
                                  ({db.project})
                                </span>
                              )}
                              {isOpen && <Badge variant="default">open</Badge>}
                            </button>
                          </td>
                          <td className="px-3 py-2 tabular-nums">{db.tables}</td>
                          <td className="text-muted-foreground px-3 py-2 tabular-nums">
                            {formatHumanBytes(db.bytes)}
                          </td>
                          <td className="text-muted-foreground max-w-xs truncate px-3 py-2 font-mono text-xs">
                            {db.path}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Tables in selected scope */}
        <Card data-slot="db-tables-card" className="gap-3 py-4 shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
            <div className="flex flex-wrap items-center gap-2">
              <Table2 className="text-muted-foreground size-4" aria-hidden="true" />
              <CardTitle className="text-base">Tables</CardTitle>
              <Badge variant="outline" className="font-mono">
                {activeScopeName}
              </Badge>
              {tablesQuery.data && (
                <span className="text-muted-foreground text-xs">
                  {tablesQuery.data.tables.length}{" "}
                  {tablesQuery.data.tables.length === 1 ? "table" : "tables"}
                </span>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy}
              disabledReason="Wait for the current database request to finish."
              onClick={() => void openSchema(null)}
            >
              <FileCode2 className="size-3.5" aria-hidden="true" />
              Scope schema
            </Button>
          </CardHeader>
          <CardContent className="px-4">
            {tablesQuery.isPending ? (
              <p className="text-muted-foreground flex items-center gap-2 py-4 text-sm">
                <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                Loading tables…
              </p>
            ) : tablesQuery.isError ? (
              <p role="alert" className="text-destructive text-sm">
                {tablesQuery.error instanceof Error
                  ? tablesQuery.error.message
                  : "Could not load tables for this scope."}
              </p>
            ) : !tablesQuery.data || tablesQuery.data.tables.length === 0 ? (
              <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-6 text-center text-sm">
                No tables in <code className="font-mono">{activeScopeName}</code> yet.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border">
                <table className="w-full text-left text-sm">
                  <thead className="bg-muted/40 text-muted-foreground border-b text-xs">
                    <tr>
                      <th className="px-3 py-2 font-medium">Name</th>
                      <th className="px-3 py-2 font-medium">Rows</th>
                      <th className="px-3 py-2 font-medium">Columns</th>
                      <th className="px-3 py-2 text-right font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y">
                    {tablesQuery.data.tables.map((table) => (
                      <tr
                        key={table.name}
                        data-slot="db-table-row"
                        data-table={table.name}
                        className="hover:bg-accent/30 transition-colors"
                      >
                        <td className="px-3 py-2">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => handlePreviewTable(table.name)}
                              className="focus-visible:ring-ring cursor-pointer rounded font-mono text-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2"
                            >
                              {table.name}
                            </button>
                            {table.kind === "view" && <Badge variant="secondary">view</Badge>}
                          </div>
                        </td>
                        <td className="px-3 py-2 tabular-nums">{table.rows}</td>
                        <td className="text-muted-foreground max-w-md px-3 py-2 font-mono text-xs break-words">
                          {formatColumnSummary(table.columns)}
                        </td>
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={isBusy}
                              disabledReason="Wait for the current query to finish."
                              onClick={() => handlePreviewTable(table.name)}
                            >
                              <Eye className="size-3.5" aria-hidden="true" />
                              Preview
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={isBusy}
                              disabledReason="Wait for the current query to finish."
                              onClick={() => void openSchema(table.name)}
                            >
                              <Code2 className="size-3.5" aria-hidden="true" />
                              Schema
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Schema Panel */}
        {schemaView && (
          <Card data-slot="db-schema-panel" className="gap-3 py-4 shadow-none">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
              <div className="flex items-center gap-2">
                <FileCode2 className="text-muted-foreground size-4" aria-hidden="true" />
                <CardTitle className="text-base">Schema — {schemaView.label}</CardTitle>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleCopySchema()}
                >
                  {copiedSchema ? (
                    <>
                      <Check className="size-3.5" aria-hidden="true" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="size-3.5" aria-hidden="true" />
                      Copy
                    </>
                  )}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setSchemaView(null)}>
                  <X className="size-3.5" aria-hidden="true" />
                  Close
                </Button>
              </div>
            </CardHeader>
            <CardContent className="px-4">
              <CodeEditor
                aria-label={`Schema for ${schemaView.label}`}
                label={`DDL · ${schemaView.label}`}
                language="plain"
                readOnly
                rows={10}
                value={schemaView.ddl}
              />
            </CardContent>
          </Card>
        )}

        {/* SQL Console */}
        <Card data-slot="db-sql-console" className="gap-4 py-4 shadow-none">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 px-4">
            <div className="flex flex-wrap items-center gap-2">
              <Terminal className="text-muted-foreground size-4" aria-hidden="true" />
              <CardTitle className="text-base">SQL Console</CardTitle>
              <Badge variant="outline" className="font-mono">
                {activeScopeName}
              </Badge>
            </div>
            <span className="text-muted-foreground text-xs">
              Run uses a read-only connection; Execute writes.
            </span>
          </CardHeader>
          <CardContent className="space-y-3 px-4">
            <CodeEditor
              aria-label="SQL query"
              label={`SQL (${activeScopeName})`}
              language="plain"
              rows={7}
              placeholder='SELECT * FROM "my_table" LIMIT 50'
              value={sql}
              onValueChange={setSql}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault();
                  if (!isBusy && sql.trim()) void runStatement(false);
                }
              }}
            />

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                data-slot="db-run-query"
                disabled={isBusy || !sql.trim()}
                disabledReason={
                  isBusy ? "Query is currently running." : "Enter a SQL statement to run."
                }
                onClick={() => void runStatement(false)}
              >
                {busyMode === "query" ? (
                  <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                ) : (
                  <Play className="size-4" aria-hidden="true" />
                )}
                Run (read-only)
              </Button>
              <Button
                type="button"
                variant="outline"
                data-slot="db-exec-write"
                disabled={isBusy || !sql.trim()}
                disabledReason={
                  isBusy ? "Statement is currently running." : "Enter a SQL statement to execute."
                }
                onClick={() => void runStatement(true)}
              >
                {busyMode === "exec" ? (
                  <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                ) : (
                  <Terminal className="size-4" aria-hidden="true" />
                )}
                Execute (write)
              </Button>
              <span
                role="status"
                data-slot="db-sql-summary"
                className="text-muted-foreground ml-auto font-mono text-xs tabular-nums"
              >
                {summaryText}
              </span>
            </div>

            {sqlError && (
              <div
                role="alert"
                data-slot="db-sql-error"
                className="text-destructive border-destructive/40 bg-destructive/5 rounded-lg border p-3 text-sm"
              >
                {sqlError}
              </div>
            )}

            {execResult && !sqlError && (
              <div
                role="status"
                data-slot="db-exec-result"
                className="bg-muted/40 rounded-lg border px-3.5 py-2.5 text-sm"
              >
                Statement executed:{" "}
                <span className="font-mono font-medium">{execResult.changes}</span>{" "}
                {execResult.changes === 1 ? "row" : "rows"} affected
                {execResult.changes > 0 && execResult.last_insert_rowid > 0 ? (
                  <>
                    {" "}
                    · last insert rowid{" "}
                    <span className="font-mono font-medium">{execResult.last_insert_rowid}</span>
                  </>
                ) : null}
                .
              </div>
            )}

            {queryResult && (
              <div data-slot="db-query-results">
                {queryResult.columns.length === 0 ? (
                  <p className="text-muted-foreground rounded-lg border border-dashed py-6 text-center text-sm">
                    No result set.
                  </p>
                ) : (
                  <div className="max-h-[28rem] overflow-auto rounded-lg border">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-muted/60 text-muted-foreground sticky top-0 border-b">
                        <tr>
                          {queryResult.columns.map((col, idx) => (
                            <th
                              key={`${col}-${idx}`}
                              className="px-3 py-2 font-mono font-medium whitespace-nowrap"
                            >
                              {col}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y">
                        {queryResult.rows.length === 0 ? (
                          <tr>
                            <td
                              colSpan={queryResult.columns.length}
                              className="text-muted-foreground px-3 py-6 text-center text-sm"
                            >
                              No rows.
                            </td>
                          </tr>
                        ) : (
                          queryResult.rows.map((row, rowIdx) => (
                            <tr key={rowIdx} className="hover:bg-accent/25">
                              {row.map((cell, cellIdx) => {
                                const formatted = formatCellValue(cell);
                                return (
                                  <td
                                    key={cellIdx}
                                    className={cn(
                                      "max-w-md px-3 py-1.5 font-mono align-top break-words whitespace-pre-wrap",
                                      formatted.isNull && "text-muted-foreground italic",
                                    )}
                                  >
                                    {formatted.text}
                                  </td>
                                );
                              })}
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </SettingsSection>
  );
}

export function DatabaseSettings() {
  const [source] = useSettingsSource();
  return <DatabaseSection key={source ?? ""} source={source} />;
}
