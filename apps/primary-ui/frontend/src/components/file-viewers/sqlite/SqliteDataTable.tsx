import { Check, KeyRound, LoaderCircle, Trash2, X } from "lucide-react";

import { cn } from "@design-system/ui";

import type { DbTableDto } from "../../../lib/files";
import { shownCell, type EditingCellState } from "./sqlite-utils";

export interface SqliteDataTableProps {
  activeTableInfo: DbTableDto | undefined;
  isPending: boolean;
  errorMessage: string | null;
  displayColumns: string[];
  rawRows: unknown[][];
  visibleRowIndices: number[];
  hasRowid: boolean;
  isInteractive: boolean;
  editingCell: EditingCellState | null;
  /** Where the row of `editingCell` is, or -1. */
  editingRowIndex: number;
  mutationBusy: boolean;
  onStartCellEdit: (rowIndex: number, colName: string, cell: unknown) => void;
  onEditCellChange: (next: EditingCellState | null) => void;
  onCommitCellEdit: () => void;
  onDeleteRow: (rowIndex: number) => void;
}

export function SqliteDataTable({
  activeTableInfo,
  isPending,
  errorMessage,
  displayColumns,
  rawRows,
  visibleRowIndices,
  hasRowid,
  isInteractive,
  editingCell,
  editingRowIndex,
  mutationBusy,
  onStartCellEdit,
  onEditCellChange,
  onCommitCellEdit,
  onDeleteRow,
}: SqliteDataTableProps) {
  return (
    <div className="min-h-0 flex-1 overflow-auto">
      {!activeTableInfo ? (
        <div className="text-muted-foreground flex h-full items-center justify-center p-6 text-xs">
          Select or create a table to inspect its rows.
        </div>
      ) : isPending ? (
        <div className="text-muted-foreground flex h-full items-center justify-center gap-2 p-6 text-xs">
          <LoaderCircle className="size-4 motion-safe:animate-spin" />
          Loading rows…
        </div>
      ) : errorMessage ? (
        <div className="text-destructive p-4 text-xs">{errorMessage}</div>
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
                        isInteractive && editingRowIndex === ri && editingCell?.colName === colName;
                      const isNullVal = cell === null || cell === undefined;
                      const shown = shownCell(cell);
                      return (
                        <td
                          key={colName}
                          aria-busy={(isEditing && editingCell.value === undefined) || undefined}
                          className={cn(
                            "border-border/60 max-w-xs border-r px-3 py-1.5 font-mono text-xs",
                            isInteractive && activeTableInfo.kind === "table" && "cursor-pointer",
                          )}
                          onClick={() => {
                            if (!isInteractive || activeTableInfo.kind !== "table" || isEditing) {
                              return;
                            }
                            onStartCellEdit(ri, colName, cell);
                          }}
                        >
                          {isEditing && editingCell.value !== undefined ? (
                            <div className="flex items-center gap-1">
                              <input
                                type="text"
                                autoFocus={editingCell.autoFocus}
                                disabled={editingCell.isNull}
                                value={editingCell.isNull ? "" : editingCell.value}
                                placeholder={editingCell.isNull ? "NULL" : ""}
                                onChange={(e) =>
                                  onEditCellChange({
                                    ...editingCell,
                                    value: e.target.value,
                                    isNull: false,
                                  })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") onCommitCellEdit();
                                  if (e.key === "Escape") onEditCellChange(null);
                                }}
                                className="border-primary bg-background min-w-[80px] flex-1 rounded border px-1.5 py-0.5 text-xs outline-none"
                              />
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onEditCellChange({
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
                                  onCommitCellEdit();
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
                                  onEditCellChange(null);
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
                              title={shown}
                            >
                              {isEditing && (
                                <LoaderCircle className="mr-1 inline-block size-3.5 motion-safe:animate-spin" />
                              )}
                              {shown}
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
                          onClick={() => onDeleteRow(ri)}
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
  );
}
