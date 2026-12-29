import { useEffect, useMemo, useRef, useState } from "react";
import { Check, X } from "lucide-react";

import { cn } from "@design-system/ui";

import { statusLabel, uiStatusOf, type TaskRow } from "../../lib/tasks";
import { TaskStatusIcon } from "./TaskStatusIcon";

const MAX_VISIBLE_OPTIONS = 80;

export function sortBlockerCandidates(tasks: readonly TaskRow[]): TaskRow[] {
  return [...tasks].sort((a, b) => {
    const aDone = a.status !== "open" ? 1 : 0;
    const bDone = b.status !== "open" ? 1 : 0;
    if (aDone !== bDone) return aDone - bDone;
    const aTime = a.updated_at || a.created_at;
    const bTime = b.updated_at || b.created_at;
    if (bTime !== aTime) return bTime - aTime;
    return a.id.localeCompare(b.id);
  });
}

export function filterBlockerCandidates(
  tasks: readonly TaskRow[],
  query: string,
  excludedIds: ReadonlySet<string>,
): TaskRow[] {
  const needle = query.trim().toLowerCase();
  const matched = tasks.filter((candidate) => {
    if (excludedIds.has(candidate.id)) return false;
    if (!needle) return true;
    const haystack =
      `${candidate.id} ${candidate.title} ${candidate.project ?? ""} ${candidate.tag ?? ""}`.toLowerCase();
    return haystack.includes(needle);
  });
  return sortBlockerCandidates(matched);
}

export interface TaskBlockerMultiSelectProps {
  allTasks: readonly TaskRow[];
  excludeTaskId?: string;
  selected: readonly string[];
  disabled?: boolean;
  onSelectedChange: (next: string[]) => void;
}

export function TaskBlockerMultiSelect({
  allTasks,
  excludeTaskId,
  selected,
  disabled = false,
  onSelectedChange,
}: TaskBlockerMultiSelectProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !containerRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const tasksById = useMemo(() => {
    const map = new Map<string, TaskRow>();
    for (const task of allTasks) map.set(task.id, task);
    return map;
  }, [allTasks]);

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const excludedSet = useMemo(
    () => (excludeTaskId ? new Set([excludeTaskId]) : new Set<string>()),
    [excludeTaskId],
  );

  const filteredOptions = useMemo(
    () => filterBlockerCandidates(allTasks, query, excludedSet),
    [allTasks, query, excludedSet],
  );
  const visibleOptions = filteredOptions.slice(0, MAX_VISIBLE_OPTIONS);
  const hiddenCount = filteredOptions.length - visibleOptions.length;

  function toggleBlocker(id: string) {
    if (selectedSet.has(id)) {
      onSelectedChange(selected.filter((item) => item !== id));
    } else {
      onSelectedChange([...selected, id]);
    }
    setQuery("");
    inputRef.current?.focus();
  }

  function removeBlocker(id: string) {
    onSelectedChange(selected.filter((item) => item !== id));
    inputRef.current?.focus();
  }

  return (
    <div ref={containerRef} data-slot="task-blocker-multiselect" className="relative">
      <div
        onClick={() => {
          if (!disabled) {
            setOpen(true);
            inputRef.current?.focus();
          }
        }}
        className={cn(
          "border-input/90 bg-muted/30 hover:bg-muted/50 focus-within:bg-background focus-within:border-ring focus-within:ring-ring/40 flex min-h-9 w-full cursor-text flex-wrap items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm transition-colors focus-within:ring-2",
          disabled && "pointer-events-none opacity-60",
        )}
      >
        {selected.map((id) => {
          const match = tasksById.get(id);
          const status = match ? uiStatusOf(match) : null;
          return (
            <span
              key={id}
              data-slot="task-blocker-chip"
              data-task-id={id}
              className="border-border bg-muted text-foreground inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs"
            >
              {status && <TaskStatusIcon status={status} size="sm" />}
              <span className="shrink-0 font-mono text-[11px]">{id}</span>
              {match && (
                <span
                  className={cn(
                    "max-w-44 truncate",
                    status === "done" || status === "archived"
                      ? "text-muted-foreground line-through"
                      : "text-foreground/90",
                  )}
                >
                  {match.title}
                </span>
              )}
              <button
                type="button"
                aria-label={`Remove blocker ${id}`}
                onClick={(event) => {
                  event.stopPropagation();
                  removeBlocker(id);
                }}
                className="text-muted-foreground hover:text-foreground -mr-0.5 rounded-full p-0.5 transition-colors"
              >
                <X aria-hidden="true" strokeWidth={1.5} className="size-3" />
              </button>
            </span>
          );
        })}

        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label="Blocked by"
          aria-expanded={open}
          aria-autocomplete="list"
          data-slot="task-blocker-input"
          disabled={disabled}
          value={query}
          placeholder={
            selected.length === 0 ? "Search tasks by ID or title…" : "Add another blocker…"
          }
          onFocus={() => setOpen(true)}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && open) {
              event.preventDefault();
              event.stopPropagation();
              setOpen(false);
              return;
            }
            if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
              const trimmed = query.trim();
              if (trimmed.length > 0) {
                event.preventDefault();
                event.stopPropagation();
                const exact = filteredOptions.find(
                  (opt) => opt.id.toLowerCase() === trimmed.toLowerCase(),
                );
                const pick = exact ?? (filteredOptions.length === 1 ? filteredOptions[0] : null);
                if (pick && !selectedSet.has(pick.id)) {
                  toggleBlocker(pick.id);
                }
              }
              return;
            }
            if (event.key === "Backspace" && query === "" && selected.length > 0) {
              onSelectedChange(selected.slice(0, -1));
            }
          }}
          className="placeholder:text-muted-foreground min-w-[160px] flex-1 bg-transparent text-sm outline-none"
        />
      </div>

      {open && (
        <div
          role="listbox"
          aria-multiselectable="true"
          aria-label="Blocker task options"
          data-slot="task-blocker-menu"
          className="bg-popover text-popover-foreground border-border absolute right-0 bottom-full left-0 z-40 mb-1.5 max-h-60 overflow-y-auto rounded-lg border p-1.5 shadow-lg"
        >
          {visibleOptions.length > 0 ? (
            <div className="space-y-0.5">
              {visibleOptions.map((candidate) => {
                const isPicked = selectedSet.has(candidate.id);
                const status = uiStatusOf(candidate);
                return (
                  <button
                    key={candidate.id}
                    type="button"
                    role="option"
                    aria-selected={isPicked}
                    data-slot="task-blocker-option"
                    data-task-id={candidate.id}
                    onClick={() => toggleBlocker(candidate.id)}
                    className={cn(
                      "hover:bg-accent focus-visible:bg-accent flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors outline-none",
                      isPicked && "bg-accent/60",
                    )}
                  >
                    <Check
                      aria-hidden="true"
                      strokeWidth={1.5}
                      className={cn("size-3.5 shrink-0", !isPicked && "invisible")}
                    />
                    <TaskStatusIcon status={status} size="sm" />
                    <span
                      className={cn(
                        "min-w-0 flex-1 truncate",
                        status === "done" || status === "archived"
                          ? "text-muted-foreground line-through"
                          : "text-foreground",
                      )}
                    >
                      {candidate.title}
                    </span>
                    <span className="text-muted-foreground shrink-0 text-[11px]">
                      {statusLabel(status)}
                    </span>
                    <span className="text-muted-foreground shrink-0 font-mono text-[11px]">
                      {candidate.id}
                    </span>
                  </button>
                );
              })}
              {hiddenCount > 0 && (
                <p className="text-muted-foreground px-2 py-1 text-center text-xs tabular-nums">
                  {hiddenCount} more tasks — refine your search
                </p>
              )}
            </div>
          ) : (
            <p className="text-muted-foreground px-2 py-3 text-center text-xs">
              {query.trim() ? "No matching tasks." : "No other tasks available."}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
