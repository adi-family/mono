import { Database, RefreshCw, Table2 } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import type { DbTableDto } from "../../../lib/files";

export interface SqliteTableSidebarProps {
  tables: DbTableDto[];
  activeTableName: string | undefined;
  onSelectTable: (tableName: string) => void;
  onRefresh: () => void;
}

export function SqliteTableSidebar({
  tables,
  activeTableName,
  onSelectTable,
  onRefresh,
}: SqliteTableSidebarProps) {
  return (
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
          onClick={onRefresh}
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
              const active = activeTableName === t.name;
              return (
                <li key={t.name}>
                  <button
                    type="button"
                    onClick={() => onSelectTable(t.name)}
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
  );
}
