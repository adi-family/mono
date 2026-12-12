import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Pencil, Plus, Search, X } from "lucide-react";

import { Badge, Button, Input, cn } from "@design-system/ui";

export type ComplexSelectItem = {
  id: string;
  label: string;
  badge?: string;
  badgeVariant?: "default" | "muted" | "outline" | "warning" | "success" | "destructive";
  description?: string;
  /** Optional group name used to build quick filter pills inside the modal. */
  group?: string;
  keywords?: string[];
};

function matchesQuery(item: ComplexSelectItem, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [
    item.label,
    item.badge ?? "",
    item.description ?? "",
    item.group ?? "",
    ...(item.keywords ?? []),
  ]
    .join(" ")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

function PickerModal({
  title,
  searchPlaceholder,
  emptyText,
  items,
  selectedIds,
  onToggle,
  onClear,
  onClose,
}: {
  title: string;
  searchPlaceholder: string;
  emptyText: string;
  items: ComplexSelectItem[];
  selectedIds: Set<string>;
  onToggle: (id: string) => void;
  onClear: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState<string>("__all__");

  useEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog?.showModal();
    searchRef.current?.focus({ preventScroll: true });
    return () => {
      dialog?.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const groups = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of items) {
      if (item.group && !seen.has(item.group)) {
        seen.add(item.group);
        list.push(item.group);
      }
    }
    return list;
  }, [items]);

  const visibleItems = useMemo(() => {
    return items.filter((item) => {
      if (groupFilter === "__selected__" && !selectedIds.has(item.id)) return false;
      if (
        groupFilter !== "__all__" &&
        groupFilter !== "__selected__" &&
        item.group !== groupFilter
      ) {
        return false;
      }
      return matchesQuery(item, query);
    });
  }, [items, groupFilter, selectedIds, query]);

  return (
    <dialog
      ref={dialogRef}
      data-slot="complex-multiselect-dialog"
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === dialogRef.current) onClose();
      }}
      className="bg-popover text-popover-foreground fixed top-1/2 left-1/2 m-0 flex max-h-[85dvh] w-[calc(100vw-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-xl border p-0 shadow-xl backdrop:bg-black/50"
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-3 border-b px-5 py-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">{title}</h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {selectedIds.size} of {items.length} selected
          </p>
        </div>
        <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={onClose}>
          <X className="size-4" aria-hidden="true" />
        </Button>
      </div>

      {/* Search & group filter bar */}
      <div className="space-y-2.5 border-b px-5 py-3">
        <div className="relative">
          <Search
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
            aria-hidden="true"
          />
          <Input
            ref={searchRef}
            type="search"
            className="pl-9"
            placeholder={searchPlaceholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>

        {(groups.length > 1 || selectedIds.size > 0) && (
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              aria-pressed={groupFilter === "__all__"}
              onClick={() => setGroupFilter("__all__")}
              className={cn(
                "cursor-pointer rounded-md border px-2.5 py-1 text-xs transition-colors",
                groupFilter === "__all__"
                  ? "border-primary bg-primary/10 text-foreground font-medium"
                  : "border-border text-muted-foreground hover:text-foreground",
              )}
            >
              All ({items.length})
            </button>
            {selectedIds.size > 0 && (
              <button
                type="button"
                aria-pressed={groupFilter === "__selected__"}
                onClick={() => setGroupFilter("__selected__")}
                className={cn(
                  "cursor-pointer rounded-md border px-2.5 py-1 text-xs transition-colors",
                  groupFilter === "__selected__"
                    ? "border-primary bg-primary/10 text-foreground font-medium"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                Selected ({selectedIds.size})
              </button>
            )}
            {groups.map((group) => (
              <button
                key={group}
                type="button"
                aria-pressed={groupFilter === group}
                onClick={() => setGroupFilter(group)}
                className={cn(
                  "cursor-pointer rounded-md border px-2.5 py-1 text-xs transition-colors",
                  groupFilter === group
                    ? "border-primary bg-primary/10 text-foreground font-medium"
                    : "border-border text-muted-foreground hover:text-foreground",
                )}
              >
                {group}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Scrollable options list */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {visibleItems.length === 0 ? (
          <p className="text-muted-foreground py-10 text-center text-sm">{emptyText}</p>
        ) : (
          <ul className="space-y-1.5">
            {visibleItems.map((item) => {
              const selected = selectedIds.has(item.id);
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => onToggle(item.id)}
                    className={cn(
                      "flex w-full cursor-pointer items-start gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors",
                      selected
                        ? "border-primary/50 bg-primary/5"
                        : "border-transparent hover:border-border hover:bg-muted/40",
                    )}
                  >
                    <span
                      className={cn(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm border transition-colors",
                        selected
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-muted-foreground/40",
                      )}
                      aria-hidden="true"
                    >
                      {selected && <Check className="size-3" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-medium break-all">
                          {item.label}
                        </span>
                        {item.badge && (
                          <Badge variant={item.badgeVariant ?? "muted"}>{item.badge}</Badge>
                        )}
                      </span>
                      {item.description && (
                        <span className="text-muted-foreground mt-1 block text-xs leading-relaxed">
                          {item.description}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between gap-3 border-t px-5 py-3">
        <div>
          {selectedIds.size > 0 && (
            <Button type="button" variant="ghost" size="sm" onClick={onClear}>
              Clear all
            </Button>
          )}
        </div>
        <Button type="button" size="sm" onClick={onClose}>
          Done
        </Button>
      </div>
    </dialog>
  );
}

/**
 * Modal-backed multiselect for complex items with badges, scopes, and multi-line descriptions.
 * Displays a compact 3-line monospace preview card (matching SystemPromptField) and opens a
 * searchable, filterable modal for browsing and toggling selections.
 */
export function ComplexMultiSelect({
  title,
  placeholder,
  searchPlaceholder,
  emptyText = "No matching items.",
  addLabel = "Select…",
  editLabel = "Manage",
  items,
  selectedIds,
  onChange,
  slot,
}: {
  title: string;
  placeholder: string;
  searchPlaceholder: string;
  emptyText?: string;
  addLabel?: string;
  editLabel?: string;
  items: ComplexSelectItem[];
  selectedIds: string[];
  onChange: (nextIds: string[]) => void;
  slot?: string;
}) {
  const [open, setOpen] = useState(false);

  const itemMap = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const previewText = useMemo(
    () => selectedIds.map((id) => itemMap.get(id)?.label ?? id).join(", "),
    [selectedIds, itemMap],
  );

  const statsText = useMemo(() => {
    const count = selectedIds.length;
    const total = items.length;
    const base = total >= count ? `${count} of ${total} selected` : `${count} selected`;
    const groups = new Set<string>();
    for (const id of selectedIds) {
      const group = itemMap.get(id)?.group;
      if (group) groups.add(group);
    }
    return groups.size > 1 ? `${base} · ${groups.size} groups` : base;
  }, [selectedIds, items.length, itemMap]);

  const toggle = (id: string) => {
    if (selectedSet.has(id)) {
      onChange(selectedIds.filter((existing) => existing !== id));
    } else {
      onChange([...selectedIds, id]);
    }
  };

  return (
    <div data-slot={slot}>
      <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border bg-background px-3.5 py-3">
        <div className="min-w-0 flex-1">
          {selectedIds.length > 0 ? (
            <>
              <p className="text-foreground line-clamp-3 font-mono text-xs leading-relaxed break-words">
                {previewText}
              </p>
              <p className="text-muted-foreground mt-2 text-xs tabular-nums">{statsText}</p>
            </>
          ) : (
            <p className="text-muted-foreground py-0.5 text-xs">{placeholder}</p>
          )}
        </div>

        <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
          {selectedIds.length > 0 ? (
            <>
              <Pencil className="size-3.5" aria-hidden="true" />
              {editLabel}
            </>
          ) : (
            <>
              <Plus className="size-3.5" aria-hidden="true" />
              {addLabel}
            </>
          )}
        </Button>
      </div>

      {open && (
        <PickerModal
          title={title}
          searchPlaceholder={searchPlaceholder}
          emptyText={emptyText}
          items={items}
          selectedIds={selectedSet}
          onToggle={toggle}
          onClear={() => onChange([])}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
