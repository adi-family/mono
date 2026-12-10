import { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Columns3,
  Plus,
  Rows3,
  Search,
  Trash2,
  X,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { columnLabel, normalizeRows, type WorkbookData } from "../../lib/tabular";

interface SpreadsheetViewerProps {
  workbook: WorkbookData;
  mode: "interactive" | "view";
  multiSheet?: boolean;
  onChange?: (next: WorkbookData) => void;
}

export function SpreadsheetViewer({
  workbook,
  mode,
  multiSheet = false,
  onChange,
}: SpreadsheetViewerProps) {
  const [activeSheetIndex, setActiveSheetIndex] = useState(0);
  const [selected, setSelected] = useState<{ row: number; col: number }>({ row: 0, col: 0 });
  const [search, setSearch] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [renamingSheet, setRenamingSheet] = useState<number | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const sheets = workbook.sheets.length > 0 ? workbook.sheets : [{ name: "Sheet1", rows: [[""]] }];
  const safeIndex = Math.min(activeSheetIndex, sheets.length - 1);
  const currentSheet = sheets[safeIndex];
  const rows = currentSheet.rows;
  const colCount = rows[0]?.length ?? 1;

  useEffect(() => {
    setSelected((prev) => ({
      row: Math.min(prev.row, Math.max(0, rows.length - 1)),
      col: Math.min(prev.col, Math.max(0, colCount - 1)),
    }));
  }, [safeIndex, rows.length, colCount]);

  function updateCurrentRows(nextRows: string[][]) {
    if (!onChange) return;
    const normalized = normalizeRows(nextRows);
    const nextSheets = sheets.map((s, idx) => (idx === safeIndex ? { ...s, rows: normalized } : s));
    onChange({ sheets: nextSheets });
  }

  function setCell(rowIdx: number, colIdx: number, value: string) {
    const next = rows.map((r, ri) =>
      ri === rowIdx ? r.map((c, ci) => (ci === colIdx ? value : c)) : r,
    );
    updateCurrentRows(next);
  }

  function addRow() {
    const insertAt = Math.min(rows.length, selected.row + 1);
    const empty = Array<string>(colCount).fill("");
    const next = [...rows.slice(0, insertAt), empty, ...rows.slice(insertAt)];
    updateCurrentRows(next);
    setSelected({ row: insertAt, col: selected.col });
  }

  function deleteRow() {
    if (rows.length <= 1) {
      updateCurrentRows([Array<string>(colCount).fill("")]);
      return;
    }
    const next = rows.filter((_, ri) => ri !== selected.row);
    updateCurrentRows(next);
    setSelected({ row: Math.max(0, selected.row - 1), col: selected.col });
  }

  function addColumn() {
    const insertAt = Math.min(colCount, selected.col + 1);
    const next = rows.map((r, ri) => [
      ...r.slice(0, insertAt),
      ri === 0 ? `Column ${colCount + 1}` : "",
      ...r.slice(insertAt),
    ]);
    updateCurrentRows(next);
    setSelected({ row: selected.row, col: insertAt });
  }

  function deleteColumn() {
    if (colCount <= 1) return;
    const next = rows.map((r) => r.filter((_, ci) => ci !== selected.col));
    updateCurrentRows(next);
    setSelected({ row: selected.row, col: Math.max(0, selected.col - 1) });
  }

  function addSheet() {
    if (!onChange) return;
    const baseName = `Sheet${sheets.length + 1}`;
    const existing = new Set(sheets.map((s) => s.name));
    let name = baseName;
    let suffix = sheets.length + 1;
    while (existing.has(name)) {
      suffix += 1;
      name = `Sheet${suffix}`;
    }
    const nextSheets = [
      ...sheets,
      {
        name,
        rows: [
          ["Column 1", "Column 2"],
          ["", ""],
        ],
      },
    ];
    onChange({ sheets: nextSheets });
    setActiveSheetIndex(nextSheets.length - 1);
    setSelected({ row: 0, col: 0 });
  }

  function commitRenameSheet(idx: number) {
    if (!onChange) return;
    const trimmed = renameDraft.trim();
    setRenamingSheet(null);
    if (!trimmed || trimmed === sheets[idx]?.name) return;
    const nextSheets = sheets.map((s, i) => (i === idx ? { ...s, name: trimmed } : s));
    onChange({ sheets: nextSheets });
  }

  function removeSheet(idx: number) {
    if (!onChange || sheets.length <= 1) return;
    const nextSheets = sheets.filter((_, i) => i !== idx);
    onChange({ sheets: nextSheets });
    setActiveSheetIndex(Math.max(0, idx - 1));
  }

  // Filtered and sorted row indices (preserving row 0 as header in view mode).
  const query = search.trim().toLowerCase();
  const visibleRowIndices = useMemo(() => {
    const indices = rows.map((_, i) => i);
    if (mode === "interactive") {
      if (!query) return indices;
      return indices.filter(
        (ri) => ri === 0 || rows[ri].some((cell) => cell.toLowerCase().includes(query)),
      );
    }
    // View mode: treat row 0 as headers, filter and sort body rows (1..n).
    let body = indices.slice(1);
    if (query) {
      body = body.filter((ri) => rows[ri].some((cell) => cell.toLowerCase().includes(query)));
    }
    if (sortCol !== null) {
      body = [...body].sort((a, b) => {
        const av = rows[a]?.[sortCol] ?? "";
        const bv = rows[b]?.[sortCol] ?? "";
        const an = Number(av);
        const bn = Number(bv);
        let cmp: number;
        if (av.trim() !== "" && bv.trim() !== "" && Number.isFinite(an) && Number.isFinite(bn)) {
          cmp = an - bn;
        } else {
          cmp = av.localeCompare(bv, undefined, { numeric: true, sensitivity: "base" });
        }
        return sortDir === "asc" ? cmp : -cmp;
      });
    }
    return body;
  }, [rows, mode, query, sortCol, sortDir]);

  function toggleSort(colIdx: number) {
    if (sortCol === colIdx) {
      if (sortDir === "asc") setSortDir("desc");
      else setSortCol(null);
    } else {
      setSortCol(colIdx);
      setSortDir("asc");
    }
  }

  const activeCellValue = rows[selected.row]?.[selected.col] ?? "";
  const activeCellRef = `${columnLabel(selected.col)}${selected.row + 1}`;

  return (
    <div data-slot="spreadsheet-viewer" className="flex min-h-0 flex-1 flex-col">
      {/* Toolbar */}
      <div className="bg-muted/30 flex flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs">
        {mode === "interactive" && (
          <>
            <div className="bg-background border-input flex items-center rounded border px-2 py-0.5 font-mono text-[11px] font-medium">
              {activeCellRef}
            </div>
            <input
              type="text"
              aria-label={`Cell ${activeCellRef} value`}
              data-slot="spreadsheet-formula-bar"
              value={activeCellValue}
              onChange={(e) => setCell(selected.row, selected.col, e.target.value)}
              placeholder="Cell value…"
              className="border-input bg-background focus:border-ring min-w-[160px] flex-1 rounded border px-2 py-1 font-mono text-xs outline-none"
            />
            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 px-2 text-xs"
                onClick={addRow}
                title="Insert row below"
              >
                <Rows3 className="size-3.5" />
                +Row
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 gap-1 px-2 text-xs"
                onClick={addColumn}
                title="Insert column right"
              >
                <Columns3 className="size-3.5" />
                +Col
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="text-muted-foreground hover:text-destructive h-7 px-1.5 text-xs"
                onClick={deleteRow}
                title="Delete selected row"
              >
                <Trash2 className="size-3.5" />
                Row
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="text-muted-foreground hover:text-destructive h-7 px-1.5 text-xs"
                onClick={deleteColumn}
                disabled={colCount <= 1}
                disabledReason="At least one column is required."
                title="Delete selected column"
              >
                <Trash2 className="size-3.5" />
                Col
              </Button>
            </div>
          </>
        )}

        <div className="border-input bg-background ml-auto flex items-center gap-1.5 rounded border px-2 py-1">
          <Search className="text-muted-foreground size-3.5 shrink-0" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter rows…"
            aria-label="Filter rows"
            data-no-file-undo="true"
            className="w-36 bg-transparent text-xs outline-none sm:w-44"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch("")}
              className="text-muted-foreground hover:text-foreground"
              aria-label="Clear filter"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
        <span className="text-muted-foreground hidden tabular-nums sm:inline">
          {rows.length} × {colCount}
        </span>
      </div>

      {/* Grid */}
      <div className="min-h-0 flex-1 overflow-auto">
        {mode === "interactive" ? (
          <table className="w-full border-collapse text-xs">
            <thead className="bg-muted/60 sticky top-0 z-10">
              <tr>
                <th className="bg-muted/80 text-muted-foreground border-border w-10 border-r border-b px-2 py-1 text-center font-mono text-[11px] font-medium">
                  #
                </th>
                {Array.from({ length: colCount }, (_, ci) => (
                  <th
                    key={ci}
                    className={cn(
                      "border-border min-w-[110px] border-r border-b px-2 py-1 text-center font-mono text-[11px] font-medium",
                      selected.col === ci
                        ? "bg-primary/15 text-foreground"
                        : "text-muted-foreground",
                    )}
                  >
                    {columnLabel(ci)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visibleRowIndices.map((ri) => {
                const row = rows[ri];
                const isHeaderRow = ri === 0;
                return (
                  <tr key={ri} className="group">
                    <td
                      className={cn(
                        "border-border sticky left-0 border-r border-b px-2 py-1 text-center font-mono text-[11px] tabular-nums select-none",
                        selected.row === ri
                          ? "bg-primary/15 text-foreground font-medium"
                          : "bg-muted/40 text-muted-foreground",
                      )}
                    >
                      {ri + 1}
                    </td>
                    {row.map((cell, ci) => {
                      const isSelected = selected.row === ri && selected.col === ci;
                      return (
                        <td
                          key={ci}
                          className={cn(
                            "border-border border-r border-b p-0 align-top",
                            isHeaderRow && "bg-muted/25 font-semibold",
                            isSelected && "ring-primary relative z-[1] ring-2 ring-inset",
                          )}
                          onClick={() => setSelected({ row: ri, col: ci })}
                        >
                          <input
                            type="text"
                            value={cell}
                            aria-label={`Cell ${columnLabel(ci)}${ri + 1}`}
                            onFocus={() => setSelected({ row: ri, col: ci })}
                            onChange={(e) => setCell(ri, ci, e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                const nextRow = Math.min(rows.length - 1, ri + 1);
                                setSelected({ row: nextRow, col: ci });
                                const nextInput = e.currentTarget
                                  .closest("tbody")
                                  ?.querySelector<HTMLInputElement>(
                                    `input[aria-label="Cell ${columnLabel(ci)}${nextRow + 1}"]`,
                                  );
                                nextInput?.focus();
                              } else if (e.key === "ArrowDown" && e.altKey) {
                                e.preventDefault();
                                setSelected({ row: Math.min(rows.length - 1, ri + 1), col: ci });
                              } else if (e.key === "ArrowUp" && e.altKey) {
                                e.preventDefault();
                                setSelected({ row: Math.max(0, ri - 1), col: ci });
                              }
                            }}
                            className={cn(
                              "w-full min-w-[110px] bg-transparent px-2 py-1.5 text-xs outline-none",
                              isHeaderRow && "font-semibold",
                            )}
                          />
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          /* View mode: clean read-only formatted data table */
          <table className="w-full border-collapse text-xs">
            <thead className="bg-muted/60 sticky top-0 z-10">
              <tr>
                <th className="text-muted-foreground border-border w-10 border-b px-3 py-2 text-right font-mono text-[11px] font-medium">
                  #
                </th>
                {(rows[0] ?? []).map((header, ci) => (
                  <th
                    key={ci}
                    className="border-border border-b px-3 py-2 text-left font-medium select-none"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort(ci)}
                      className="hover:text-foreground inline-flex items-center gap-1 text-left"
                    >
                      <span>{header || columnLabel(ci)}</span>
                      {sortCol === ci ? (
                        sortDir === "asc" ? (
                          <ArrowUp className="size-3" />
                        ) : (
                          <ArrowDown className="size-3" />
                        )
                      ) : (
                        <ArrowUpDown className="text-muted-foreground/50 size-3" />
                      )}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-border/60 divide-y">
              {visibleRowIndices.length === 0 ? (
                <tr>
                  <td
                    colSpan={colCount + 1}
                    className="text-muted-foreground px-4 py-8 text-center text-xs"
                  >
                    No matching rows.
                  </td>
                </tr>
              ) : (
                visibleRowIndices.map((ri, displayIdx) => (
                  <tr key={ri} className="hover:bg-accent/40 transition-colors">
                    <td className="text-muted-foreground px-3 py-2 text-right font-mono text-[11px] tabular-nums">
                      {displayIdx + 1}
                    </td>
                    {rows[ri].map((cell, ci) => (
                      <td key={ci} className="max-w-xs truncate px-3 py-2" title={cell}>
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}
      </div>

      {/* Sheet tabs for multi-sheet workbooks (XLSX) */}
      {multiSheet && (
        <div
          data-slot="spreadsheet-sheet-tabs"
          className="bg-muted/40 flex shrink-0 items-center gap-1 overflow-x-auto border-t px-2 py-1"
        >
          {sheets.map((sheet, idx) => {
            const active = idx === safeIndex;
            return (
              <div
                key={`${sheet.name}-${idx}`}
                className={cn(
                  "flex items-center gap-1 rounded px-2.5 py-1 text-xs transition-colors",
                  active
                    ? "bg-background text-foreground font-medium shadow-xs ring-1 ring-border"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                )}
              >
                {renamingSheet === idx ? (
                  <input
                    type="text"
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={() => commitRenameSheet(idx)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") commitRenameSheet(idx);
                      if (e.key === "Escape") setRenamingSheet(null);
                    }}
                    className="w-24 bg-transparent text-xs outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setActiveSheetIndex(idx);
                      setSortCol(null);
                    }}
                    onDoubleClick={() => {
                      if (mode !== "interactive") return;
                      setRenamingSheet(idx);
                      setRenameDraft(sheet.name);
                    }}
                    className="truncate"
                    title={mode === "interactive" ? "Double-click to rename sheet" : sheet.name}
                  >
                    {sheet.name}
                  </button>
                )}
                {mode === "interactive" && sheets.length > 1 && active && (
                  <button
                    type="button"
                    onClick={() => removeSheet(idx)}
                    className="text-muted-foreground hover:text-destructive ml-0.5"
                    aria-label={`Remove sheet ${sheet.name}`}
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            );
          })}
          {mode === "interactive" && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-6 shrink-0"
              onClick={addSheet}
              aria-label="Add sheet"
              title="Add sheet"
            >
              <Plus className="size-3.5" />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
