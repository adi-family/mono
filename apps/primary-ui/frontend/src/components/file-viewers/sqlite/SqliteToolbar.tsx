import {
  ChevronLeft,
  ChevronRight,
  FileCode2,
  Plus,
  Search,
  Table2,
  Terminal,
  X,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import type { DbTableDto } from "../../../lib/files";
import type { SqliteTab } from "./sqlite-utils";

export interface SqliteToolbarProps {
  activeTab: SqliteTab;
  onSelectTab: (tab: SqliteTab) => void;
  activeTableInfo: DbTableDto | undefined;
  isInteractive: boolean;
  onStartInsertRow: () => void;
  search: string;
  onSearchChange: (value: string) => void;
  page: number;
  totalPages: number;
  /** How many rows the page has, if the server left out the rest of it. */
  cutNote: string | null;
  onPrevPage: () => void;
  onNextPage: () => void;
}

export function SqliteToolbar({
  activeTab,
  onSelectTab,
  activeTableInfo,
  isInteractive,
  onStartInsertRow,
  search,
  onSearchChange,
  page,
  totalPages,
  cutNote,
  onPrevPage,
  onNextPage,
}: SqliteToolbarProps) {
  return (
    <div className="bg-muted/30 flex flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs">
      <div className="bg-muted flex items-center rounded-md p-0.5">
        <button
          type="button"
          onClick={() => onSelectTab("data")}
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
          onClick={() => onSelectTab("sql")}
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
          onClick={() => onSelectTab("schema")}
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
              onClick={onStartInsertRow}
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
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Filter page…"
              aria-label="Filter rows"
              data-no-file-undo="true"
              className="w-32 bg-transparent text-xs outline-none sm:w-44"
            />
            {search && (
              <button
                type="button"
                onClick={() => onSearchChange("")}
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
              onClick={onPrevPage}
              aria-label="Previous page"
            >
              <ChevronLeft className="size-3.5" />
            </Button>
            <span className="text-muted-foreground text-[11px]">
              {cutNote && `${cutNote} of page `}
              {page + 1} / {totalPages}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6"
              disabled={page + 1 >= totalPages}
              disabledReason="Already on the last page."
              onClick={onNextPage}
              aria-label="Next page"
            >
              <ChevronRight className="size-3.5" />
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
