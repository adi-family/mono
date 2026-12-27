import { useEffect, useRef, useState, type RefObject } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Copy,
  FileText,
  LoaderCircle,
  MoreHorizontal,
  Network,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import {
  baseSubtitle,
  formatKnowledgeAge,
  noteExcerpt,
  scopedBaseKey,
  type KnowledgeBaseDto,
  type KnowledgeNoteDto,
} from "../../lib/knowledge";
import { ScopeIcon } from "./ScopeIcon";
import { SearchModeToggle } from "./SearchModeToggle";
import type { SearchMode } from "./useKnowledgeActions";

export interface VisibleKnowledgeEntry {
  key: string;
  note: KnowledgeNoteDto;
  score?: number;
}

export function KnowledgeNotesPane({
  multiSource = false,
  mobileVisible,
  isGlobalSearch,
  trimmedGlobal,
  globalQuery,
  globalResultsSearchRef,
  globalResultBaseCount,
  globalSearchSemantic,
  activeBase,
  baseByKey,
  baseQuery,
  trimmedBaseQuery,
  searchMode,
  isSearching,
  activeSearchError,
  notesPending,
  notesError,
  baseNotesLoadedCount,
  visibleEntries,
  selectedEntryKey,
  busy,
  labelForBase,
  onBackToBases,
  onChangeGlobalQuery,
  onChangeBaseQuery,
  onChangeSearchMode,
  onReembed,
  onOpenBaseSimilarity,
  onNewNote,
  onCopyBaseRef,
  onCopyBaseId,
  onDeleteBase,
  onPickNote,
  onLoadMore,
}: {
  multiSource?: boolean;
  mobileVisible: boolean;
  isGlobalSearch: boolean;
  trimmedGlobal: string;
  globalQuery: string;
  globalResultsSearchRef: RefObject<HTMLInputElement | null>;
  globalResultBaseCount: number;
  globalSearchSemantic: boolean | undefined;
  activeBase: KnowledgeBaseDto | null;
  baseByKey: ReadonlyMap<string, KnowledgeBaseDto>;
  baseQuery: string;
  trimmedBaseQuery: string;
  searchMode: SearchMode;
  isSearching: boolean;
  activeSearchError: unknown;
  notesPending: boolean;
  notesError: unknown;
  baseNotesLoadedCount: number;
  visibleEntries: readonly VisibleKnowledgeEntry[];
  selectedEntryKey: string | null;
  busy: boolean;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onBackToBases: () => void;
  onChangeGlobalQuery: (value: string) => void;
  onChangeBaseQuery: (value: string) => void;
  onChangeSearchMode: (mode: SearchMode) => void;
  onReembed: (base: KnowledgeBaseDto) => void;
  onOpenBaseSimilarity: (base: KnowledgeBaseDto) => void;
  onNewNote: (base: KnowledgeBaseDto) => void;
  onCopyBaseRef?: (base: KnowledgeBaseDto) => void;
  onCopyBaseId: (baseId: string) => void;
  onDeleteBase: (base: KnowledgeBaseDto) => void;
  onPickNote: (entryKey: string) => void;
  onLoadMore: () => void;
}) {
  const [baseMenuOpen, setBaseMenuOpen] = useState(false);
  const baseMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setBaseMenuOpen(false);
  }, [activeBase?.node, activeBase?.id]);

  useEffect(() => {
    if (!baseMenuOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !baseMenuRef.current?.contains(event.target)) {
        setBaseMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setBaseMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [baseMenuOpen]);

  return (
    <section
      data-region="notes-list"
      aria-label="Notes"
      className={cn(
        "border-border flex min-h-0 min-w-0 flex-[2] flex-col overflow-hidden lg:flex lg:border-r",
        mobileVisible ? "flex" : "hidden md:flex",
      )}
    >
      {/* GLOBAL RESULTS HEADER */}
      {isGlobalSearch ? (
        <div className="border-border flex shrink-0 flex-col gap-3 border-b px-5 py-4 lg:px-6">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              aria-label="Back to knowledge bases"
              onClick={onBackToBases}
              className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-7 items-center justify-center rounded-md md:hidden"
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
            </button>
            <Search
              aria-hidden="true"
              strokeWidth={1.8}
              className="text-muted-foreground size-4.5 shrink-0"
            />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <h1 className="truncate text-base font-semibold">Results for “{trimmedGlobal}”</h1>
              <span className="text-muted-foreground text-xs">
                {isSearching
                  ? searchMode === "semantic"
                    ? "Searching by meaning…"
                    : "Searching by words…"
                  : `${visibleEntries.length} ${visibleEntries.length === 1 ? "note" : "notes"} in ${globalResultBaseCount} ${globalResultBaseCount === 1 ? "knowledge base" : "knowledge bases"}`}
              </span>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 px-2.5 text-xs"
              onClick={() => onChangeGlobalQuery("")}
            >
              <X aria-hidden="true" className="size-3.5" />
              Clear
            </Button>
          </div>
          <label
            data-region="global-search"
            className="border-input bg-background focus-within:ring-ring/50 text-muted-foreground flex h-8.5 items-center gap-2 rounded-lg border px-2.5 focus-within:ring-2"
          >
            <Search aria-hidden="true" strokeWidth={2} className="size-3.5 shrink-0" />
            <input
              ref={globalResultsSearchRef}
              autoFocus
              type="search"
              aria-label="Search all knowledge"
              placeholder="Search all knowledge"
              value={globalQuery}
              onChange={(event) => onChangeGlobalQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && globalQuery) onChangeGlobalQuery("");
              }}
              className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[13px] outline-none"
            />
          </label>
          <div className="flex items-center justify-between gap-2">
            <SearchModeToggle searchMode={searchMode} onChange={onChangeSearchMode} compact />
            {globalSearchSemantic !== undefined && (
              <span className="text-muted-foreground text-[11px]">
                {globalSearchSemantic ? "Ranked by meaning" : "Ranked by words"}
              </span>
            )}
          </div>
        </div>
      ) : activeBase ? (
        /* BASE HEADER + PER-BASE SEARCH */
        <div className="border-border flex shrink-0 flex-col gap-3 border-b px-5 py-4 lg:px-6">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              aria-label="Back to knowledge bases"
              onClick={onBackToBases}
              className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-7 items-center justify-center rounded-md md:hidden"
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
            </button>
            <ScopeIcon
              level={activeBase.level}
              className="text-muted-foreground size-4.5 shrink-0"
            />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <h1 className="truncate text-base font-semibold">{labelForBase(activeBase)}</h1>
              <span className="text-muted-foreground truncate text-xs">
                {baseSubtitle(activeBase)}
                {multiSource ? ` · ${sourceName(activeBase.node)}` : ""}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {activeBase.stale > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  disabledReason="Wait for the current action to finish."
                  className="h-8 gap-1.5 px-2.5 text-xs"
                  onClick={() => onReembed(activeBase)}
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={cn("size-3.5", busy && "motion-safe:animate-spin")}
                  />
                  Re-embed
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                data-slot="knowledge-new-note"
                className="h-8 gap-1.5 px-2.5 text-xs"
                onClick={() => onNewNote(activeBase)}
              >
                <Plus aria-hidden="true" strokeWidth={2} className="size-3.5" />
                New note
              </Button>
              <div ref={baseMenuRef} className="relative">
                <button
                  type="button"
                  aria-label="Base actions"
                  aria-haspopup="menu"
                  aria-expanded={baseMenuOpen}
                  onClick={() => setBaseMenuOpen((open) => !open)}
                  className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-8 items-center justify-center rounded-md transition-colors"
                >
                  <MoreHorizontal aria-hidden="true" className="size-4" />
                </button>
                {baseMenuOpen && (
                  <div
                    role="menu"
                    className="bg-popover text-popover-foreground border-border absolute right-0 z-30 mt-1 w-48 rounded-md border p-1 shadow-md"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setBaseMenuOpen(false);
                        onOpenBaseSimilarity(activeBase);
                      }}
                      className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                    >
                      <Network aria-hidden="true" className="size-3.5" />
                      Explore similarity
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={busy}
                      onClick={() => {
                        setBaseMenuOpen(false);
                        onReembed(activeBase);
                      }}
                      className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs disabled:opacity-50"
                    >
                      <RefreshCw aria-hidden="true" className="size-3.5" />
                      Re-embed stale notes
                    </button>
                    {onCopyBaseRef && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setBaseMenuOpen(false);
                          onCopyBaseRef(activeBase);
                        }}
                        className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                      >
                        <Copy aria-hidden="true" className="size-3.5" />
                        Copy base reference
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setBaseMenuOpen(false);
                        onCopyBaseId(activeBase.id);
                      }}
                      className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                    >
                      <Copy aria-hidden="true" className="size-3.5 opacity-60" />
                      Copy base address
                    </button>
                    <div role="separator" className="bg-border my-1 h-px" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setBaseMenuOpen(false);
                        onDeleteBase(activeBase);
                      }}
                      className="text-destructive hover:bg-destructive/10 flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                      Delete base
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>

          {activeBase.description && (
            <p className="text-muted-foreground line-clamp-2 text-xs leading-relaxed">
              {activeBase.description}
            </p>
          )}

          {activeBase.error && (
            <div
              role="alert"
              className="border-destructive/30 bg-destructive/10 text-destructive flex items-start gap-2 rounded-md border px-3 py-2 text-xs"
            >
              <AlertCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              <span>{activeBase.error}</span>
            </div>
          )}

          {/* Per-base search */}
          <div className="flex items-center gap-2">
            <label
              data-region="base-search"
              className="border-input bg-background focus-within:ring-ring/50 text-muted-foreground flex h-8.5 min-w-0 flex-1 items-center gap-2 rounded-lg border px-2.5 focus-within:ring-2"
            >
              <Search aria-hidden="true" strokeWidth={2} className="size-3.5 shrink-0" />
              <input
                type="search"
                aria-label="Search in this knowledge base"
                placeholder={`Search in ${labelForBase(activeBase)}`}
                value={baseQuery}
                onChange={(event) => onChangeBaseQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && baseQuery) onChangeBaseQuery("");
                }}
                className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[13px] outline-none"
              />
              {baseQuery && (
                <button
                  type="button"
                  aria-label="Clear base search"
                  onClick={() => onChangeBaseQuery("")}
                  className="text-muted-foreground hover:text-foreground inline-flex size-5 items-center justify-center rounded"
                >
                  <X aria-hidden="true" className="size-3" />
                </button>
              )}
            </label>
            {trimmedBaseQuery && (
              <SearchModeToggle searchMode={searchMode} onChange={onChangeSearchMode} compact />
            )}
          </div>
        </div>
      ) : null}

      {/* Scrollable notes list body */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {activeSearchError ? (
          <div role="alert" className="m-4 rounded-lg border p-4 text-xs">
            <p className="font-medium">
              {searchMode === "semantic" ? "Semantic search unavailable" : "Search failed"}
            </p>
            <p className="text-muted-foreground mt-1 leading-relaxed">
              {activeSearchError instanceof Error
                ? activeSearchError.message
                : "The search request failed."}
            </p>
            {searchMode === "semantic" && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-3 h-7 text-xs"
                onClick={() => onChangeSearchMode("text")}
              >
                Search by words instead
              </Button>
            )}
          </div>
        ) : isSearching || (!isGlobalSearch && notesPending) ? (
          <div
            role="status"
            className="text-muted-foreground flex items-center gap-2 px-6 py-10 text-xs"
          >
            <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
            {isSearching ? "Searching…" : "Loading notes…"}
          </div>
        ) : !isGlobalSearch && notesError ? (
          <div role="alert" className="m-4 rounded-lg border p-4 text-xs">
            <p className="font-medium">Couldn’t load notes.</p>
            <p className="text-muted-foreground mt-1">
              {notesError instanceof Error ? notesError.message : "The request failed."}
            </p>
          </div>
        ) : visibleEntries.length > 0 ? (
          <div role="list" aria-label="Notes">
            {visibleEntries.map(({ key, note, score }) => {
              const isSelected = selectedEntryKey === key;
              const excerpt = noteExcerpt(note.body, 160);
              const hitBase = baseByKey.get(scopedBaseKey(note.node, note.base));
              const updatedAge = formatKnowledgeAge(note.updated_at || note.created_at);
              return (
                <button
                  key={key}
                  type="button"
                  role="listitem"
                  data-slot="knowledge-note-row"
                  data-note-id={note.id}
                  data-source={note.node ?? ""}
                  data-selected={isSelected ? "true" : undefined}
                  onClick={() => onPickNote(key)}
                  className={cn(
                    "border-border focus-visible:ring-ring grid w-full grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-3 border-b px-5 py-3.5 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset lg:px-6",
                    isSelected ? "bg-muted/70" : "hover:bg-muted/40 bg-transparent",
                  )}
                >
                  <FileText
                    aria-hidden="true"
                    strokeWidth={1.8}
                    className="text-muted-foreground mt-0.5 size-4"
                  />
                  <span className="flex min-w-0 flex-col gap-1">
                    <span className="truncate font-medium">{note.title || note.id}</span>
                    {excerpt && (
                      <span className="text-muted-foreground line-clamp-2 text-[13px] leading-snug">
                        {excerpt}
                      </span>
                    )}
                    <span className="text-muted-foreground flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
                      {isGlobalSearch && (
                        <span className="inline-flex min-w-0 items-center gap-1">
                          <ScopeIcon
                            level={hitBase?.level ?? "global"}
                            className="size-3 shrink-0"
                          />
                          <span className="truncate">{labelForBase(hitBase, note.base)}</span>
                        </span>
                      )}
                      {isGlobalSearch && multiSource && (
                        <span
                          data-slot="knowledge-note-source"
                          className="inline-flex min-w-0 items-center gap-1"
                        >
                          <Network
                            aria-hidden="true"
                            strokeWidth={1.5}
                            className="size-3 shrink-0"
                          />
                          <span className="truncate">{sourceName(note.node)}</span>
                        </span>
                      )}
                      {score !== undefined && (
                        <span className="font-mono text-[11px]">{Math.round(score * 100)}%</span>
                      )}
                      {!isGlobalSearch && (note.tags ?? []).length > 0 && (
                        <span className="inline-flex items-center gap-1 font-mono text-[11px]">
                          {(note.tags ?? []).slice(0, 3).map((tag) => (
                            <span
                              key={tag}
                              className="bg-muted/80 rounded px-1.5 py-0.5 text-[11px]"
                            >
                              {tag}
                            </span>
                          ))}
                          {(note.tags ?? []).length > 3 && (
                            <span>+{(note.tags ?? []).length - 3}</span>
                          )}
                        </span>
                      )}
                      {!note.embedded && (
                        <span className="text-warning text-[11px]">not embedded</span>
                      )}
                    </span>
                  </span>
                  <span className="text-muted-foreground shrink-0 font-mono text-xs">
                    {updatedAge}
                  </span>
                </button>
              );
            })}

            {!isGlobalSearch &&
              !trimmedBaseQuery &&
              activeBase &&
              activeBase.notes > baseNotesLoadedCount && (
                <div className="flex items-center justify-between px-6 py-3 text-xs">
                  <span className="text-muted-foreground">
                    Showing {baseNotesLoadedCount} of {activeBase.notes} notes
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={onLoadMore}
                  >
                    Load more
                  </Button>
                </div>
              )}
          </div>
        ) : (
          <div
            data-slot="knowledge-notes-empty"
            className="text-muted-foreground px-6 py-10 text-[13px]"
          >
            {isGlobalSearch || trimmedBaseQuery
              ? `No notes match “${isGlobalSearch ? trimmedGlobal : trimmedBaseQuery}”.`
              : activeBase?.level === "agent"
                ? "This agent has no notes yet. Add one, or let the agent write its own while it works."
                : "No notes in this knowledge base yet."}
          </div>
        )}
      </div>
    </section>
  );
}
