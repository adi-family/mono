import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Layers, Plus, Search, Sparkles, X } from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Button, Input, cn } from "@design-system/ui";

import type { LlmBackend } from "../../lib/agents";
import {
  formatTokens,
  isGroupBackend,
  newLlmBackendHref,
  softwareCategoryForRuntime,
} from "../../lib/llm-backends";

function backendGroupLabel(backend: LlmBackend): string {
  if (isGroupBackend(backend)) return "Groups";
  const runtime = (backend.runtime ?? "").trim();
  const sw = runtime ? softwareCategoryForRuntime(runtime) : null;
  if (sw) return sw.label;
  if (runtime === "harness:adi") return "Direct API";
  return runtime || "Other";
}

function matchesBackendQuery(backend: LlmBackend, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const haystack = [
    backend.id,
    backend.label ?? "",
    backend.runtime ?? "",
    backend.model ?? "",
    backend.provider ?? "",
    backendGroupLabel(backend),
    ...(backend.members ?? []),
    backend.hold?.describe ?? "",
  ]
    .join(" ")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}

function backendDetails(backend: LlmBackend): string {
  if (isGroupBackend(backend)) {
    const members = backend.members ?? [];
    if (members.length === 0) return "Empty fallback group";
    return `Fallback order: ${members.join(" → ")}`;
  }
  return [
    backend.runtime,
    backend.provider,
    backend.model,
    backend.context_tokens ? `${formatTokens(backend.context_tokens)} ctx` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Searchable, filterable modal dialog for picking LLM backends to add to (or toggle in) an
 * agent's fallback chain. Matches the ComplexMultiSelect / SecretSelectField modal language.
 */
export function LlmBackendPickerModal({
  backends,
  selectedIds,
  onToggle,
  onClose,
}: {
  backends: readonly LlmBackend[];
  selectedIds: readonly string[];
  onToggle: (id: string) => void;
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

  const selectedOrder = useMemo(() => {
    const map = new Map<string, number>();
    selectedIds.forEach((id, index) => map.set(id, index + 1));
    return map;
  }, [selectedIds]);

  const sortedBackends = useMemo(() => {
    return [...backends].sort((a, b) => {
      // Available backends ahead of held backends, then alphabetical by label/id.
      const aHeld = a.hold ? 1 : 0;
      const bHeld = b.hold ? 1 : 0;
      if (aHeld !== bHeld) return aHeld - bHeld;
      return (a.label || a.id).localeCompare(b.label || b.id);
    });
  }, [backends]);

  const groups = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const backend of sortedBackends) {
      const label = backendGroupLabel(backend);
      if (!seen.has(label)) {
        seen.add(label);
        list.push(label);
      }
    }
    return list;
  }, [sortedBackends]);

  const visibleBackends = useMemo(() => {
    return sortedBackends.filter((backend) => {
      if (groupFilter === "__selected__" && !selectedOrder.has(backend.id)) return false;
      if (
        groupFilter !== "__all__" &&
        groupFilter !== "__selected__" &&
        backendGroupLabel(backend) !== groupFilter
      ) {
        return false;
      }
      return matchesBackendQuery(backend, query);
    });
  }, [sortedBackends, groupFilter, selectedOrder, query]);

  function handleSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const trimmed = query.trim();
    const exact = trimmed ? visibleBackends.find((b) => b.id === trimmed) : undefined;
    const target = exact ?? (visibleBackends.length === 1 ? visibleBackends[0] : undefined);
    if (target) {
      onToggle(target.id);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      data-slot="llm-backend-picker-dialog"
      aria-label="Select LLM backends"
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
          <h2 className="text-base font-semibold">Select LLM backends</h2>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {selectedOrder.size === 0
              ? `Choose one or more of ${backends.length} backends for this agent’s fallback chain.`
              : `${selectedOrder.size} of ${backends.length} in chain · click to add or remove.`}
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
            data-slot="llm-backend-picker-search"
            aria-label="Search LLM backends"
            className="pl-9"
            placeholder="Search by name, model, runtime, or provider…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
        </div>

        {(groups.length > 1 || selectedOrder.size > 0) && (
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
              All ({backends.length})
            </button>
            {selectedOrder.size > 0 && (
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
                In chain ({selectedOrder.size})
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
        {visibleBackends.length === 0 ? (
          <p className="text-muted-foreground py-10 text-center text-sm">
            No matching LLM backends.
          </p>
        ) : (
          <ul className="space-y-1.5" role="listbox" aria-label="LLM backends">
            {visibleBackends.map((backend) => {
              const rank = selectedOrder.get(backend.id);
              const selected = rank !== undefined;
              const isGroup = isGroupBackend(backend);
              const details = backendDetails(backend);
              const showIdBesideLabel = Boolean(backend.label && backend.label !== backend.id);
              return (
                <li key={backend.id}>
                  <button
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-llm-backend-option={backend.id}
                    onClick={() => onToggle(backend.id)}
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
                        <span className="text-xs font-medium break-all">
                          {backend.label || backend.id}
                        </span>
                        {showIdBesideLabel && (
                          <code className="text-muted-foreground font-mono text-[11px] break-all">
                            {backend.id}
                          </code>
                        )}
                        {selected && (
                          <Badge variant="default" className="font-mono text-[11px] tabular-nums">
                            #{rank}
                          </Badge>
                        )}
                        {isGroup ? (
                          <Badge variant="muted">
                            <Layers className="mr-1 size-3" aria-hidden="true" />
                            Group · {(backend.members ?? []).length}
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-[11px]">
                            <Sparkles className="mr-1 size-3 opacity-70" aria-hidden="true" />
                            {backendGroupLabel(backend)}
                          </Badge>
                        )}
                        {backend.hold && <Badge variant="warning">{backend.hold.describe}</Badge>}
                      </span>
                      {details && (
                        <span className="text-muted-foreground mt-1 block font-mono text-[11px] leading-relaxed break-words">
                          {details}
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
        <Button asChild type="button" variant="ghost" size="sm">
          <Link to={newLlmBackendHref()}>
            <Plus className="size-3.5" aria-hidden="true" />
            New LLM backend
          </Link>
        </Button>
        <Button type="button" size="sm" data-slot="llm-backend-picker-done" onClick={onClose}>
          Done
        </Button>
      </div>
    </dialog>
  );
}
