import { Check, KeyRound, LoaderCircle, X } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import type { DbTableDto } from "../../../lib/files";
import type { InsertDraft } from "./sqlite-utils";

export interface SqliteInsertRowPanelProps {
  tableInfo: DbTableDto;
  insertDraft: InsertDraft;
  onChangeDraft: (updater: (prev: InsertDraft) => InsertDraft) => void;
  mutationBusy: boolean;
  onCommit: () => void;
  onClose: () => void;
}

export function SqliteInsertRowPanel({
  tableInfo,
  insertDraft,
  onChangeDraft,
  mutationBusy,
  onCommit,
  onClose,
}: SqliteInsertRowPanelProps) {
  return (
    <div className="bg-muted/25 border-b p-3">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-semibold">
          Insert into <code className="font-mono">{tableInfo.name}</code>
        </span>
        <button
          type="button"
          onClick={onClose}
          className="text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {tableInfo.columns.map((col) => {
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
                      onChangeDraft((prev) => ({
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
                  draft.isNull ? "NULL" : col.pk ? "auto (leave blank)" : col.decl_type || "value"
                }
                onChange={(e) =>
                  onChangeDraft((prev) => ({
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
        <Button type="button" size="sm" variant="ghost" className="h-7 text-xs" onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          className="h-7 text-xs"
          disabled={mutationBusy}
          disabledReason="Inserting row…"
          onClick={onCommit}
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
  );
}
