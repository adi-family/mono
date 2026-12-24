import { Code2, LoaderCircle, Play } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { formatRowCount } from "../../../lib/database";
import type { DbExecResult, DbQueryResult } from "../../../lib/files";
import { formatCell } from "./sqlite-utils";

export interface SqliteQueryPanelProps {
  sqlText: string;
  onSqlTextChange: (value: string) => void;
  sqlBusy: boolean;
  sqlError: string | null;
  sqlQueryResult: DbQueryResult | null;
  sqlExecResult: DbExecResult | null;
  isInteractive: boolean;
  onRunSql: (write: boolean) => void;
}

export function SqliteQueryPanel({
  sqlText,
  onSqlTextChange,
  sqlBusy,
  sqlError,
  sqlQueryResult,
  sqlExecResult,
  isInteractive,
  onRunSql,
}: SqliteQueryPanelProps) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-col gap-2 border-b p-3">
        <textarea
          value={sqlText}
          onChange={(e) => onSqlTextChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              onRunSql(false);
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
            onClick={() => onRunSql(false)}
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
              onClick={() => onRunSql(true)}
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
        {sqlQueryResult && (
          <p role="status" className="text-muted-foreground text-xs tabular-nums">
            {formatRowCount(sqlQueryResult)}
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
  );
}
