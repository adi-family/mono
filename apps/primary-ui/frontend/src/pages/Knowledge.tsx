import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowLeft,
  Bot,
  Check,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  FileText,
  Folder,
  Globe,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { Button, cn } from "@design-system/ui";

import { ChatMarkdown } from "../components/ChatMarkdown";
import { BaseFormDialog } from "../components/knowledge/BaseFormDialog";
import { NoteFormDialog } from "../components/knowledge/NoteFormDialog";
import { ConfirmDialog } from "../components/settings/ConfirmDialog";
import { sourceName } from "../lib/app-chat-sources";
import { copyText } from "../lib/copy-text";
import { useKnowledgeSource } from "../lib/knowledge-source";
import {
  baseDisplayName,
  baseInitial,
  baseSubtitle,
  buildProjectNameMap,
  filterNotesLocally,
  formatKnowledgeAge,
  formatKnowledgeTimestamp,
  groupKnowledgeBases,
  isHttpUrl,
  knowledgeAgentsKey,
  knowledgeKey,
  knowledgeNotesKey,
  knowledgeProjectsKey,
  knowledgeRequest,
  knowledgeSearchKey,
  loadKnowledge,
  loadKnowledgeAgents,
  loadKnowledgeNotes,
  loadKnowledgeProjects,
  noteExcerpt,
  searchKnowledge,
  type EditKnowledgeNoteInput,
  type KnowledgeBaseDto,
  type KnowledgeHitDto,
  type KnowledgeLevel,
  type KnowledgeNoteDto,
  type KnowledgeNotesResponse,
  type KnowledgeReembedResponse,
  type KnowledgeSavedResponse,
  type KnowledgeState,
  type NewKnowledgeBaseInput,
  type NewKnowledgeNoteInput,
} from "../lib/knowledge";

const NOTES_PAGE_SIZE = 200;

type SearchMode = "semantic" | "text";

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function ScopeIcon({ level, className = "size-4" }: { level: string; className?: string }) {
  if (level === "agent") return <Bot aria-hidden="true" strokeWidth={1.8} className={className} />;
  if (level === "project")
    return <Folder aria-hidden="true" strokeWidth={1.8} className={className} />;
  return <Globe aria-hidden="true" strokeWidth={1.8} className={className} />;
}

function useKnowledgeActions(source?: string) {
  const cache = useQueryClient();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run<T>(fn: () => Promise<T>): Promise<T | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The knowledge action failed. Try again.");
      return null;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return {
    busy,
    error,
    clearError: () => setError(null),
    createBase: (input: NewKnowledgeBaseInput) =>
      run(async () => {
        const next = await knowledgeRequest<KnowledgeState>(
          source,
          "/knowledge/base/create",
          input,
        );
        cache.setQueryData(knowledgeKey(source), next);
        return next;
      }),
    removeBase: (base: string) =>
      run(async () => {
        const next = await knowledgeRequest<KnowledgeState>(source, "/knowledge/base/remove", {
          base,
        });
        cache.setQueryData(knowledgeKey(source), next);
        void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", base] });
        void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
        return next;
      }),
    addNote: (input: NewKnowledgeNoteInput) =>
      run(async () => {
        const saved = await knowledgeRequest<KnowledgeSavedResponse>(
          source,
          "/knowledge/note/add",
          input,
        );
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", input.base] });
        void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
        return saved;
      }),
    editNote: (input: EditKnowledgeNoteInput) =>
      run(async () => {
        const saved = await knowledgeRequest<KnowledgeSavedResponse>(
          source,
          "/knowledge/note/edit",
          input,
        );
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", input.base] });
        void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
        return saved;
      }),
    removeNote: (base: string, id: string) =>
      run(async () => {
        const next = await knowledgeRequest<KnowledgeNotesResponse>(
          source,
          "/knowledge/note/remove",
          { base, id },
        );
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", base] });
        void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
        return next;
      }),
    reembed: (base: string) =>
      run(async () => {
        const report = await knowledgeRequest<KnowledgeReembedResponse>(
          source,
          "/knowledge/reembed",
          { base },
        );
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", base] });
        return report;
      }),
  };
}

export function Knowledge() {
  const [source] = useKnowledgeSource();
  // Another machine has its own knowledge bases: reset local selection when switching machines.
  return <KnowledgeWorkspace key={source ?? ""} source={source} />;
}

function KnowledgeWorkspace({ source }: { source?: string }) {
  const machine = source ? sourceName(source) : "this machine";
  const [searchParams, setSearchParams] = useSearchParams();
  const initialBase = searchParams.get("base");
  const initialNote = searchParams.get("note");
  const initialQuery = searchParams.get("q") ?? "";

  const [view, setView] = useState<"home" | "base">(initialBase ? "base" : "home");
  const [selectedBaseId, setSelectedBaseId] = useState<string | null>(initialBase);
  const [selectedNoteKey, setSelectedNoteKey] = useState<string | null>(
    initialBase && initialNote ? `${initialBase}\0${initialNote}` : null,
  );
  const [globalQuery, setGlobalQuery] = useState(initialQuery);
  const [baseQuery, setBaseQuery] = useState("");
  const [searchMode, setSearchMode] = useState<SearchMode>("semantic");
  const [notesLimit, setNotesLimit] = useState(NOTES_PAGE_SIZE);
  const [mobilePane, setMobilePane] = useState<"bases" | "notes" | "note">(
    initialNote ? "note" : initialBase || initialQuery ? "notes" : "bases",
  );

  const [noteDialog, setNoteDialog] = useState<
    { mode: "create"; baseId: string } | { mode: "edit"; note: KnowledgeNoteDto } | null
  >(null);
  const [baseDialogLevel, setBaseDialogLevel] = useState<KnowledgeLevel | null>(null);
  const [deleteBaseTarget, setDeleteBaseTarget] = useState<KnowledgeBaseDto | null>(null);
  const [deleteNoteTarget, setDeleteNoteTarget] = useState<KnowledgeNoteDto | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [baseMenuOpen, setBaseMenuOpen] = useState(false);
  const [noteMenuOpen, setNoteMenuOpen] = useState(false);
  const [copiedNoteId, setCopiedNoteId] = useState(false);

  const homeSearchRef = useRef<HTMLInputElement>(null);
  const globalResultsSearchRef = useRef<HTMLInputElement>(null);
  const baseMenuRef = useRef<HTMLDivElement>(null);
  const noteMenuRef = useRef<HTMLDivElement>(null);

  const actions = useKnowledgeActions(source);

  useEffect(() => {
    document.title = "Knowledge — ADI";
  }, []);

  // Close menus on outside click or Escape.
  useEffect(() => {
    if (!baseMenuOpen && !noteMenuOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (
        baseMenuOpen &&
        event.target instanceof Node &&
        !baseMenuRef.current?.contains(event.target)
      ) {
        setBaseMenuOpen(false);
      }
      if (
        noteMenuOpen &&
        event.target instanceof Node &&
        !noteMenuRef.current?.contains(event.target)
      ) {
        setNoteMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setBaseMenuOpen(false);
        setNoteMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [baseMenuOpen, noteMenuOpen]);

  const knowledgeQuery = useQuery({
    queryKey: knowledgeKey(source),
    queryFn: loadKnowledge(source),
    refetchInterval: source ? 30000 : 15000,
    retry: false,
  });

  const projectsQuery = useQuery({
    queryKey: knowledgeProjectsKey(source),
    queryFn: loadKnowledgeProjects(source),
    staleTime: 60000,
    retry: false,
  });

  const agentsQuery = useQuery({
    queryKey: knowledgeAgentsKey(source),
    queryFn: loadKnowledgeAgents(source),
    staleTime: 60000,
    retry: false,
  });

  const bases = knowledgeQuery.data?.bases ?? [];
  const providers = knowledgeQuery.data?.providers ?? [];
  const loadedModel = knowledgeQuery.data?.model ?? null;
  const projectNames = useMemo(
    () => buildProjectNameMap(projectsQuery.data ?? []),
    [projectsQuery.data],
  );
  const grouped = useMemo(() => groupKnowledgeBases(bases, projectNames), [bases, projectNames]);
  const baseById = useMemo(() => new Map(bases.map((b) => [b.id, b])), [bases]);

  const trimmedGlobal = globalQuery.trim();
  const isGlobalSearch = trimmedGlobal.length > 0;
  const isHome = view === "home" && !isGlobalSearch;

  const debouncedGlobalQuery = useDebouncedValue(trimmedGlobal, searchMode === "text" ? 180 : 350);
  const trimmedBaseQuery = baseQuery.trim();
  const debouncedBaseQuery = useDebouncedValue(trimmedBaseQuery, searchMode === "text" ? 180 : 350);

  // Cmd/Ctrl+K jumps to or focuses global search.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (isGlobalSearch) {
          globalResultsSearchRef.current?.focus();
          globalResultsSearchRef.current?.select();
        } else if (isHome) {
          homeSearchRef.current?.focus();
          homeSearchRef.current?.select();
        } else {
          setView("home");
          setBaseQuery("");
          setNotice(null);
          setMobilePane("bases");
          window.requestAnimationFrame(() => {
            homeSearchRef.current?.focus();
            homeSearchRef.current?.select();
          });
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isHome, isGlobalSearch]);

  // Keep URL search params synchronized without polluting browser history on every keystroke.
  useEffect(() => {
    const next = new URLSearchParams();
    if (trimmedGlobal) {
      next.set("q", trimmedGlobal);
    } else if (view === "base" && selectedBaseId) {
      next.set("base", selectedBaseId);
      if (selectedNoteKey) {
        const [noteBase, noteId] = selectedNoteKey.split("\0");
        if (noteBase === selectedBaseId && noteId) {
          next.set("note", noteId);
        }
      }
    }
    const currentStr = searchParams.toString();
    const nextStr = next.toString();
    if (currentStr !== nextStr) {
      setSearchParams(next, { replace: true });
    }
  }, [view, selectedBaseId, selectedNoteKey, trimmedGlobal, searchParams, setSearchParams]);

  // Active base (when in base view).
  const activeBase = useMemo(() => {
    if (selectedBaseId && baseById.has(selectedBaseId)) {
      return baseById.get(selectedBaseId)!;
    }
    return bases[0] ?? null;
  }, [selectedBaseId, baseById, bases]);

  // Fetch notes for the currently open base.
  const notesQuery = useQuery({
    queryKey: knowledgeNotesKey(source, activeBase?.id ?? "", notesLimit),
    queryFn: loadKnowledgeNotes(source, activeBase?.id ?? "", notesLimit),
    enabled: !isHome && !isGlobalSearch && Boolean(activeBase?.id),
    retry: false,
  });

  // Global search across all bases.
  const globalSearchQuery = useQuery({
    queryKey: knowledgeSearchKey(source, debouncedGlobalQuery, searchMode === "text", []),
    queryFn: searchKnowledge(source, debouncedGlobalQuery, {
      text: searchMode === "text",
      bases: [],
      limit: 50,
    }),
    enabled: debouncedGlobalQuery.length > 0,
    retry: false,
  });

  // Per-base search: run server search when semantic mode is selected, or when the base holds more
  // notes than are currently loaded in the list so nothing outside the first page is missed.
  const baseNotesLoaded = notesQuery.data?.notes ?? [];
  const shouldUseServerBaseSearch =
    !isGlobalSearch &&
    !isHome &&
    Boolean(activeBase?.id) &&
    debouncedBaseQuery.length > 0 &&
    (searchMode === "semantic" || (activeBase?.notes ?? 0) > baseNotesLoaded.length);

  const baseSearchQuery = useQuery({
    queryKey: knowledgeSearchKey(
      source,
      debouncedBaseQuery,
      searchMode === "text",
      activeBase ? [activeBase.id] : [],
    ),
    queryFn: searchKnowledge(source, debouncedBaseQuery, {
      text: searchMode === "text",
      bases: activeBase ? [activeBase.id] : [],
      limit: 50,
    }),
    enabled: shouldUseServerBaseSearch,
    retry: false,
  });

  // Compute the visible notes list (either global hits, server base hits, or locally filtered notes).
  const visibleEntries: {
    key: string;
    note: KnowledgeNoteDto;
    score?: number;
  }[] = useMemo(() => {
    if (isGlobalSearch) {
      return (globalSearchQuery.data?.hits ?? []).map((hit: KnowledgeHitDto) => ({
        key: `${hit.base}\0${hit.id}`,
        note: hit,
        score: hit.score,
      }));
    }
    if (shouldUseServerBaseSearch) {
      return (baseSearchQuery.data?.hits ?? []).map((hit: KnowledgeHitDto) => ({
        key: `${hit.base}\0${hit.id}`,
        note: hit,
        score: hit.score,
      }));
    }
    const filtered = trimmedBaseQuery
      ? filterNotesLocally(baseNotesLoaded, trimmedBaseQuery)
      : baseNotesLoaded;
    return filtered.map((note) => ({
      key: `${note.base || activeBase?.id || ""}\0${note.id}`,
      note,
    }));
  }, [
    isGlobalSearch,
    globalSearchQuery.data,
    shouldUseServerBaseSearch,
    baseSearchQuery.data,
    trimmedBaseQuery,
    baseNotesLoaded,
    activeBase,
  ]);

  // Resolve the selected note.
  const selectedEntry = useMemo(() => {
    if (visibleEntries.length === 0) return null;
    if (selectedNoteKey) {
      const match = visibleEntries.find((entry) => entry.key === selectedNoteKey);
      if (match) return match;
    }
    return visibleEntries[0];
  }, [visibleEntries, selectedNoteKey]);

  const selectedNote = selectedEntry?.note ?? null;
  const noteBase = selectedNote ? (baseById.get(selectedNote.base) ?? activeBase) : activeBase;

  const totalNotes = useMemo(() => bases.reduce((sum, b) => sum + b.notes, 0), [bases]);
  const totalStale = useMemo(() => bases.reduce((sum, b) => sum + b.stale, 0), [bases]);
  const globalResultBaseCount = useMemo(
    () => new Set((globalSearchQuery.data?.hits ?? []).map((h) => h.base)).size,
    [globalSearchQuery.data],
  );

  function goHome() {
    setView("home");
    setGlobalQuery("");
    setBaseQuery("");
    setNotice(null);
    setMobilePane("bases");
  }

  function openBase(baseId: string, noteId?: string | null) {
    setView("base");
    setSelectedBaseId(baseId);
    setSelectedNoteKey(noteId ? `${baseId}\0${noteId}` : null);
    setGlobalQuery("");
    setBaseQuery("");
    setNotesLimit(NOTES_PAGE_SIZE);
    setNotice(null);
    setBaseMenuOpen(false);
    setMobilePane(noteId ? "note" : "notes");
  }

  function pickNote(entryKey: string) {
    setSelectedNoteKey(entryKey);
    setNoteMenuOpen(false);
    setCopiedNoteId(false);
    setMobilePane("note");
  }

  function labelForBase(base: KnowledgeBaseDto | null | undefined, fallbackId?: string): string {
    if (base) return baseDisplayName(base, projectNames);
    return fallbackId || "Knowledge";
  }

  async function handleCopy(text: string) {
    const ok = await copyText(text);
    if (ok) {
      setCopiedNoteId(true);
      window.setTimeout(() => setCopiedNoteId(false), 1800);
    }
  }

  async function handleReembed(base: KnowledgeBaseDto) {
    setBaseMenuOpen(false);
    const report = await actions.reembed(base.id);
    if (!report) return;
    if (report.failed.length > 0) {
      setNotice(
        `Embedded ${report.embedded} of ${report.scanned} notes (${report.failed.length} failed).`,
      );
    } else if (report.embedded === 0) {
      setNotice(`All ${report.scanned} notes in ${labelForBase(base)} are already up to date.`);
    } else {
      setNotice(
        `Embedded ${report.embedded} ${report.embedded === 1 ? "note" : "notes"} (${report.chunks} chunks).`,
      );
    }
  }

  const activeSearchError = isGlobalSearch
    ? globalSearchQuery.error
    : shouldUseServerBaseSearch
      ? baseSearchQuery.error
      : null;

  const isSearching =
    (isGlobalSearch && (globalSearchQuery.isFetching || trimmedGlobal !== debouncedGlobalQuery)) ||
    (shouldUseServerBaseSearch &&
      (baseSearchQuery.isFetching || trimmedBaseQuery !== debouncedBaseQuery));

  const renderSidebarGroup = (
    title: string,
    level: KnowledgeLevel,
    items: readonly KnowledgeBaseDto[],
    roundedAvatar: boolean,
  ) => {
    if (items.length === 0) return null;
    return (
      <div className="flex flex-col gap-0.5">
        <div className="text-muted-foreground flex items-center gap-2 px-2.5 pb-1.5 text-xs">
          <ScopeIcon level={level} className="size-3.5 shrink-0" />
          <span>{title}</span>
          <span className="ml-auto font-mono text-[11px] opacity-70">{items.length}</span>
        </div>
        {items.map((base) => {
          const display = labelForBase(base);
          const isActive = !isHome && !isGlobalSearch && activeBase?.id === base.id;
          return (
            <button
              key={base.id}
              type="button"
              data-slot="knowledge-base-item"
              data-base-id={base.id}
              data-active={isActive ? "true" : undefined}
              onClick={() => openBase(base.id)}
              title={`${display} (${base.id})`}
              className={cn(
                "focus-visible:ring-ring flex h-10 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm outline-none transition-colors focus-visible:ring-2",
                isActive
                  ? "bg-muted text-foreground font-medium"
                  : "text-foreground/90 hover:bg-muted/50 bg-transparent",
              )}
            >
              <span
                className={cn(
                  "bg-muted text-foreground/90 flex size-6 shrink-0 items-center justify-center text-[11px] font-semibold",
                  roundedAvatar ? "rounded-full" : "rounded-md",
                )}
              >
                {baseInitial(display)}
              </span>
              <span className="min-w-0 flex-1 truncate">{display}</span>
              <span className="text-muted-foreground shrink-0 font-mono text-xs">{base.notes}</span>
            </button>
          );
        })}
      </div>
    );
  };

  const renderSearchModeToggle = (compact = false) => (
    <div
      role="group"
      aria-label="Search mode"
      data-slot="knowledge-search-mode"
      className="bg-muted/60 inline-flex shrink-0 items-center rounded-lg border p-0.5 text-xs"
    >
      <button
        type="button"
        aria-pressed={searchMode === "semantic"}
        onClick={() => setSearchMode("semantic")}
        className={cn(
          "inline-flex items-center gap-1 rounded-md transition-colors",
          compact ? "h-6 px-2 text-[11px]" : "h-7 px-2.5 text-xs",
          searchMode === "semantic"
            ? "bg-background text-foreground font-medium shadow-xs"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        <Sparkles aria-hidden="true" className="size-3" />
        By meaning
      </button>
      <button
        type="button"
        aria-pressed={searchMode === "text"}
        onClick={() => setSearchMode("text")}
        className={cn(
          "inline-flex items-center gap-1 rounded-md transition-colors",
          compact ? "h-6 px-2 text-[11px]" : "h-7 px-2.5 text-xs",
          searchMode === "text"
            ? "bg-background text-foreground font-medium shadow-xs"
            : "text-muted-foreground hover:text-foreground",
        )}
      >
        By words
      </button>
    </div>
  );

  return (
    <main
      data-region="knowledge-page"
      aria-label="Knowledge"
      className="bg-background text-foreground flex min-h-0 flex-1 overflow-hidden text-sm"
    >
      {/* 1. KNOWLEDGE BASES SIDEBAR */}
      <nav
        data-region="knowledge-bases"
        aria-label="Knowledge bases"
        className={cn(
          "border-border flex w-full shrink-0 flex-col gap-5 overflow-y-auto px-3 py-5 md:flex md:w-[252px] md:border-r lg:w-[268px]",
          mobilePane !== "bases" && !isHome ? "hidden" : "flex",
        )}
      >
        {/* 1a. Global Home button */}
        <button
          type="button"
          data-slot="knowledge-global-nav"
          data-active={isHome ? "true" : undefined}
          onClick={goHome}
          className={cn(
            "focus-visible:ring-ring flex h-10 w-full shrink-0 items-center gap-2.5 rounded-md px-2.5 text-left text-sm outline-none transition-colors focus-visible:ring-2",
            isHome
              ? "bg-muted text-foreground font-medium"
              : "text-foreground/90 hover:bg-muted/50 bg-transparent",
          )}
        >
          <Globe aria-hidden="true" strokeWidth={1.8} className="size-4 shrink-0" />
          <span>Global</span>
          <span className="text-muted-foreground ml-auto font-mono text-xs">{totalNotes}</span>
        </button>

        {/* Base groups */}
        <div className="flex flex-1 flex-col gap-5">
          {renderSidebarGroup("Agents", "agent", grouped.agent, true)}
          {renderSidebarGroup("Projects", "project", grouped.project, false)}
          {renderSidebarGroup("Shared", "global", grouped.global, false)}
        </div>

        {/* New base button */}
        <button
          type="button"
          data-slot="knowledge-new-base-sidebar"
          onClick={() => {
            actions.clearError();
            setBaseDialogLevel("global");
          }}
          className="text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:ring-ring flex h-9 w-full shrink-0 items-center gap-2 rounded-md px-2.5 text-[13px] outline-none transition-colors focus-visible:ring-2"
        >
          <Plus aria-hidden="true" strokeWidth={2} className="size-3.5 shrink-0" />
          New knowledge base
        </button>
      </nav>

      {/* Main area: loading / error / Home / 2-pane base+note view */}
      {knowledgeQuery.isPending && !knowledgeQuery.data ? (
        <div
          role="status"
          className="text-muted-foreground flex flex-1 items-center justify-center gap-2 p-10 text-sm"
        >
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
          Loading knowledge on {machine}…
        </div>
      ) : knowledgeQuery.isError && !knowledgeQuery.data ? (
        <div className="flex flex-1 items-center justify-center p-8">
          <div role="alert" className="max-w-md rounded-xl border p-6">
            <p className="font-medium">Couldn’t load knowledge on {machine}.</p>
            <p className="text-muted-foreground mt-1 text-sm">
              {knowledgeQuery.error instanceof Error
                ? knowledgeQuery.error.message
                : "The request failed."}
            </p>
            <Button
              type="button"
              variant="outline"
              className="mt-4"
              onClick={() => void knowledgeQuery.refetch()}
            >
              Try again
            </Button>
          </div>
        </div>
      ) : isHome ? (
        /* 0. HOME VIEW: Global search + Agents + Projects + Shared */
        <section
          data-region="knowledge-home"
          aria-label="Knowledge home"
          className="flex min-w-0 flex-1 flex-col gap-9 overflow-y-auto px-6 py-8 lg:px-12 lg:py-10"
        >
          {/* 0a. GLOBAL HERO + SEARCH */}
          <div data-region="home-global" className="flex max-w-[760px] flex-col gap-4">
            <div className="flex items-center gap-2.5">
              <Globe
                aria-hidden="true"
                strokeWidth={1.8}
                className="text-muted-foreground size-5.5 shrink-0"
              />
              <h1 className="text-2xl font-semibold tracking-tight">Knowledge</h1>
            </div>
            <p className="text-muted-foreground text-sm">
              {totalNotes.toLocaleString()} {totalNotes === 1 ? "note" : "notes"} in {bases.length}{" "}
              {bases.length === 1 ? "knowledge base" : "knowledge bases"}
              {totalStale > 0 ? ` · ${totalStale} stale` : ""}
              {loadedModel ? (
                <>
                  {" · "}
                  <span className="font-mono text-xs">{loadedModel}</span>
                </>
              ) : null}
            </p>
            <label className="border-input bg-muted/30 focus-within:border-ring focus-within:ring-ring/40 text-muted-foreground flex h-12 items-center gap-2.5 rounded-[10px] border px-3.5 transition-shadow focus-within:ring-2">
              <Search aria-hidden="true" strokeWidth={2} className="size-4.5 shrink-0" />
              <input
                ref={homeSearchRef}
                type="search"
                data-slot="knowledge-home-search"
                aria-label="Search all knowledge"
                placeholder="Search across every agent, project, and shared knowledge base"
                value={globalQuery}
                onChange={(event) => {
                  setGlobalQuery(event.target.value);
                  if (event.target.value.trim()) setMobilePane("notes");
                }}
                className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[15px] outline-none"
              />
              <kbd className="border-border text-muted-foreground hidden rounded border px-1.5 py-0.5 font-mono text-xs sm:inline">
                ⌘K
              </kbd>
            </label>
            <div className="flex flex-wrap items-center gap-3">
              {renderSearchModeToggle()}
              <span className="text-muted-foreground text-xs">
                {searchMode === "semantic"
                  ? "Embeddings — finds notes by what you meant"
                  : "Full text — instant keyword match"}
              </span>
            </div>
          </div>

          {bases.length === 0 ? (
            <div
              data-slot="knowledge-empty"
              className="border-border flex max-w-md flex-col items-start gap-3 rounded-xl border p-6"
            >
              <p className="font-medium">No knowledge bases yet</p>
              <p className="text-muted-foreground text-sm leading-relaxed">
                Create a shared, project, or agent knowledge base to store notes that agents and
                humans can search by meaning.
              </p>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  actions.clearError();
                  setBaseDialogLevel("global");
                }}
              >
                <Plus aria-hidden="true" className="size-3.5" />
                New knowledge base
              </Button>
            </div>
          ) : (
            <>
              {/* 0b. AGENTS */}
              {grouped.agent.length > 0 && (
                <div data-region="home-agents" className="flex flex-col gap-3">
                  <div className="text-muted-foreground flex items-center gap-2">
                    <Bot aria-hidden="true" strokeWidth={1.8} className="size-4 shrink-0" />
                    <h2 className="text-foreground text-[15px] font-medium">Agents</h2>
                    <span className="font-mono text-xs">{grouped.agent.length}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="ml-auto h-8 gap-1.5 px-2.5 text-xs"
                      onClick={() => {
                        actions.clearError();
                        setBaseDialogLevel("agent");
                      }}
                    >
                      <Plus aria-hidden="true" className="size-3.5" />
                      New base
                    </Button>
                  </div>
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
                    {grouped.agent.map((base) => {
                      const display = labelForBase(base);
                      const age = formatKnowledgeAge(base.updated_at || base.created_at);
                      return (
                        <button
                          key={base.id}
                          type="button"
                          data-slot="knowledge-home-card"
                          data-base-id={base.id}
                          onClick={() => openBase(base.id)}
                          className="border-border hover:bg-muted/40 focus-visible:ring-ring flex flex-col items-start gap-2.5 rounded-[10px] border bg-transparent p-4 text-left text-sm outline-none transition-colors focus-visible:ring-2"
                        >
                          <span className="flex w-full items-center gap-2.5">
                            <span className="bg-muted text-foreground flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold">
                              {baseInitial(display)}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-medium">{display}</span>
                          </span>
                          <span className="text-muted-foreground w-full truncate text-[13px]">
                            {base.description ||
                              (base.memory ? "Agent memory" : `agent · ${base.name}`)}
                          </span>
                          <span className="text-muted-foreground flex w-full items-center gap-3 font-mono text-xs">
                            <span className="inline-flex items-center gap-1">
                              <FileText aria-hidden="true" strokeWidth={1.8} className="size-3" />
                              {base.notes} {base.notes === 1 ? "note" : "notes"}
                            </span>
                            <span>{age === "now" ? "just now" : `${age} ago`}</span>
                            {base.stale > 0 && (
                              <span className="text-warning ml-auto">{base.stale} stale</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {grouped.agent.length > 0 &&
                (grouped.project.length > 0 || grouped.global.length > 0) && (
                  <div className="bg-border h-px shrink-0" />
                )}

              {/* 0c. PROJECTS */}
              {grouped.project.length > 0 && (
                <div data-region="home-projects" className="flex flex-col gap-3">
                  <div className="text-muted-foreground flex items-center gap-2">
                    <Folder aria-hidden="true" strokeWidth={1.8} className="size-4 shrink-0" />
                    <h2 className="text-foreground text-[15px] font-medium">Projects</h2>
                    <span className="font-mono text-xs">{grouped.project.length}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="ml-auto h-8 gap-1.5 px-2.5 text-xs"
                      onClick={() => {
                        actions.clearError();
                        setBaseDialogLevel("project");
                      }}
                    >
                      <Plus aria-hidden="true" className="size-3.5" />
                      New base
                    </Button>
                  </div>
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
                    {grouped.project.map((base) => {
                      const display = labelForBase(base);
                      const ownerLabel =
                        (base.owner && projectNames.get(base.owner)) || base.owner || "";
                      const age = formatKnowledgeAge(base.updated_at || base.created_at);
                      return (
                        <button
                          key={base.id}
                          type="button"
                          data-slot="knowledge-home-card"
                          data-base-id={base.id}
                          onClick={() => openBase(base.id)}
                          className="border-border hover:bg-muted/40 focus-visible:ring-ring flex flex-col items-start gap-2.5 rounded-[10px] border bg-transparent p-4 text-left text-sm outline-none transition-colors focus-visible:ring-2"
                        >
                          <span className="flex w-full items-center gap-2.5">
                            <span className="bg-muted text-foreground flex size-7 shrink-0 items-center justify-center rounded-md text-xs font-semibold">
                              {baseInitial(base.name)}
                            </span>
                            <span className="flex min-w-0 flex-1 flex-col">
                              <span className="truncate font-medium">{base.name}</span>
                              <span className="text-muted-foreground truncate text-xs">
                                {ownerLabel || display}
                              </span>
                            </span>
                          </span>
                          {base.description && (
                            <span className="text-muted-foreground line-clamp-2 w-full text-[13px] leading-snug">
                              {base.description}
                            </span>
                          )}
                          <span className="text-muted-foreground flex w-full items-center gap-3 font-mono text-xs">
                            <span className="inline-flex items-center gap-1">
                              <FileText aria-hidden="true" strokeWidth={1.8} className="size-3" />
                              {base.notes} {base.notes === 1 ? "note" : "notes"}
                            </span>
                            <span>{age === "now" ? "just now" : `${age} ago`}</span>
                            {base.stale > 0 && (
                              <span className="text-warning ml-auto">{base.stale} stale</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {grouped.project.length > 0 && grouped.global.length > 0 && (
                <div className="bg-border h-px shrink-0" />
              )}

              {/* 0d. SHARED (GLOBAL) BASES */}
              {grouped.global.length > 0 && (
                <div data-region="home-shared" className="flex flex-col gap-3">
                  <div className="text-muted-foreground flex items-center gap-2">
                    <Globe aria-hidden="true" strokeWidth={1.8} className="size-4 shrink-0" />
                    <h2 className="text-foreground text-[15px] font-medium">Shared</h2>
                    <span className="font-mono text-xs">{grouped.global.length}</span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="ml-auto h-8 gap-1.5 px-2.5 text-xs"
                      onClick={() => {
                        actions.clearError();
                        setBaseDialogLevel("global");
                      }}
                    >
                      <Plus aria-hidden="true" className="size-3.5" />
                      New base
                    </Button>
                  </div>
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
                    {grouped.global.map((base) => {
                      const display = labelForBase(base);
                      const age = formatKnowledgeAge(base.updated_at || base.created_at);
                      return (
                        <button
                          key={base.id}
                          type="button"
                          data-slot="knowledge-home-card"
                          data-base-id={base.id}
                          onClick={() => openBase(base.id)}
                          className="border-border hover:bg-muted/40 focus-visible:ring-ring flex flex-col items-start gap-2.5 rounded-[10px] border bg-transparent p-4 text-left text-sm outline-none transition-colors focus-visible:ring-2"
                        >
                          <span className="flex w-full items-center gap-2.5">
                            <span className="bg-muted text-foreground flex size-7 shrink-0 items-center justify-center rounded-md text-xs font-semibold">
                              {baseInitial(display)}
                            </span>
                            <span className="min-w-0 flex-1 truncate font-medium">{display}</span>
                          </span>
                          {base.description && (
                            <span className="text-muted-foreground line-clamp-2 w-full text-[13px] leading-snug">
                              {base.description}
                            </span>
                          )}
                          <span className="text-muted-foreground flex w-full items-center gap-3 font-mono text-xs">
                            <span className="inline-flex items-center gap-1">
                              <FileText aria-hidden="true" strokeWidth={1.8} className="size-3" />
                              {base.notes} {base.notes === 1 ? "note" : "notes"}
                            </span>
                            <span>{age === "now" ? "just now" : `${age} ago`}</span>
                            {base.stale > 0 && (
                              <span className="text-warning ml-auto">{base.stale} stale</span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      ) : (
        /* 2 & 3. NOTES LIST + SELECTED NOTE */
        <>
          {/* 2. NOTES LIST */}
          <section
            data-region="notes-list"
            aria-label="Notes"
            className={cn(
              "border-border flex min-h-0 min-w-0 flex-[2] flex-col overflow-hidden lg:flex lg:border-r",
              mobilePane === "notes" ? "flex" : "hidden md:flex",
            )}
          >
            {/* 2a. GLOBAL RESULTS HEADER */}
            {isGlobalSearch ? (
              <div className="border-border flex shrink-0 flex-col gap-3 border-b px-5 py-4 lg:px-6">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    aria-label="Back to knowledge bases"
                    onClick={() => setMobilePane("bases")}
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
                    <h1 className="truncate text-base font-semibold">
                      Results for “{trimmedGlobal}”
                    </h1>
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
                    onClick={() => setGlobalQuery("")}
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
                    onChange={(event) => setGlobalQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape" && globalQuery) setGlobalQuery("");
                    }}
                    className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[13px] outline-none"
                  />
                </label>
                <div className="flex items-center justify-between gap-2">
                  {renderSearchModeToggle(true)}
                  {globalSearchQuery.data && (
                    <span className="text-muted-foreground text-[11px]">
                      {globalSearchQuery.data.semantic ? "Ranked by meaning" : "Ranked by words"}
                    </span>
                  )}
                </div>
              </div>
            ) : activeBase ? (
              /* 2b. BASE HEADER + PER-BASE SEARCH */
              <div className="border-border flex shrink-0 flex-col gap-3 border-b px-5 py-4 lg:px-6">
                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    aria-label="Back to knowledge bases"
                    onClick={() => setMobilePane("bases")}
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
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {activeBase.stale > 0 && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={actions.busy}
                        disabledReason="Wait for the current action to finish."
                        className="h-8 gap-1.5 px-2.5 text-xs"
                        onClick={() => void handleReembed(activeBase)}
                      >
                        <RefreshCw
                          aria-hidden="true"
                          className={cn("size-3.5", actions.busy && "motion-safe:animate-spin")}
                        />
                        Re-embed
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      data-slot="knowledge-new-note"
                      className="h-8 gap-1.5 px-2.5 text-xs"
                      onClick={() => {
                        actions.clearError();
                        setNoteDialog({ mode: "create", baseId: activeBase.id });
                      }}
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
                            disabled={actions.busy}
                            onClick={() => void handleReembed(activeBase)}
                            className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs disabled:opacity-50"
                          >
                            <RefreshCw aria-hidden="true" className="size-3.5" />
                            Re-embed stale notes
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setBaseMenuOpen(false);
                              void handleCopy(activeBase.id);
                            }}
                            className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                          >
                            <Copy aria-hidden="true" className="size-3.5" />
                            Copy base address
                          </button>
                          <div role="separator" className="bg-border my-1 h-px" />
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setBaseMenuOpen(false);
                              actions.clearError();
                              setDeleteBaseTarget(activeBase);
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

                {notice && (
                  <div
                    role="status"
                    className="border-border bg-muted/50 text-foreground flex items-center justify-between gap-2 rounded-md border px-3 py-1.5 text-xs"
                  >
                    <span>{notice}</span>
                    <button
                      type="button"
                      aria-label="Dismiss notice"
                      onClick={() => setNotice(null)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X aria-hidden="true" className="size-3.5" />
                    </button>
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
                      onChange={(event) => setBaseQuery(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Escape" && baseQuery) setBaseQuery("");
                      }}
                      className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-[13px] outline-none"
                    />
                    {baseQuery && (
                      <button
                        type="button"
                        aria-label="Clear base search"
                        onClick={() => setBaseQuery("")}
                        className="text-muted-foreground hover:text-foreground inline-flex size-5 items-center justify-center rounded"
                      >
                        <X aria-hidden="true" className="size-3" />
                      </button>
                    )}
                  </label>
                  {trimmedBaseQuery && renderSearchModeToggle(true)}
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
                      onClick={() => setSearchMode("text")}
                    >
                      Search by words instead
                    </Button>
                  )}
                </div>
              ) : isSearching || (!isGlobalSearch && notesQuery.isPending && !notesQuery.data) ? (
                <div
                  role="status"
                  className="text-muted-foreground flex items-center gap-2 px-6 py-10 text-xs"
                >
                  <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                  {isSearching ? "Searching…" : "Loading notes…"}
                </div>
              ) : !isGlobalSearch && notesQuery.isError ? (
                <div role="alert" className="m-4 rounded-lg border p-4 text-xs">
                  <p className="font-medium">Couldn’t load notes.</p>
                  <p className="text-muted-foreground mt-1">
                    {notesQuery.error instanceof Error
                      ? notesQuery.error.message
                      : "The request failed."}
                  </p>
                </div>
              ) : visibleEntries.length > 0 ? (
                <div role="list" aria-label="Notes">
                  {visibleEntries.map(({ key, note, score }) => {
                    const isSelected = selectedEntry?.key === key;
                    const excerpt = noteExcerpt(note.body, 160);
                    const hitBase = baseById.get(note.base);
                    const updatedAge = formatKnowledgeAge(note.updated_at || note.created_at);
                    return (
                      <button
                        key={key}
                        type="button"
                        role="listitem"
                        data-slot="knowledge-note-row"
                        data-note-id={note.id}
                        data-selected={isSelected ? "true" : undefined}
                        onClick={() => pickNote(key)}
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
                            {score !== undefined && (
                              <span className="font-mono text-[11px]">
                                {Math.round(score * 100)}%
                              </span>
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
                    activeBase.notes > baseNotesLoaded.length && (
                      <div className="flex items-center justify-between px-6 py-3 text-xs">
                        <span className="text-muted-foreground">
                          Showing {baseNotesLoaded.length} of {activeBase.notes} notes
                        </span>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 text-xs"
                          onClick={() => setNotesLimit((current) => current + NOTES_PAGE_SIZE)}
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

          {/* 3. SELECTED NOTE VIEW */}
          <article
            data-region="note-view"
            aria-label="Note"
            className={cn(
              "min-h-0 min-w-0 flex-[3] flex-col overflow-y-auto px-6 py-6 lg:flex lg:px-8",
              mobilePane === "note" ? "flex" : "hidden lg:flex",
            )}
          >
            {selectedNote ? (
              <div className="flex flex-col gap-5">
                {/* Top breadcrumb + actions */}
                <div className="text-muted-foreground flex items-center gap-2 text-[13px]">
                  <button
                    type="button"
                    aria-label="Back to notes list"
                    onClick={() => setMobilePane("notes")}
                    className="hover:bg-muted/60 hover:text-foreground inline-flex size-7 items-center justify-center rounded-md lg:hidden"
                  >
                    <ArrowLeft aria-hidden="true" className="size-4" />
                  </button>
                  {noteBase ? (
                    <button
                      type="button"
                      onClick={() => openBase(noteBase.id, selectedNote.id)}
                      className="hover:text-foreground max-w-52 truncate transition-colors"
                    >
                      {labelForBase(noteBase, selectedNote.base)}
                    </button>
                  ) : (
                    <span className="truncate">{selectedNote.base}</span>
                  )}
                  <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 opacity-60" />
                  <span className="truncate font-mono text-xs">{selectedNote.id}</span>

                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      aria-label="Edit note"
                      title="Edit note"
                      data-slot="knowledge-edit-note"
                      onClick={() => {
                        actions.clearError();
                        setNoteDialog({ mode: "edit", note: selectedNote });
                      }}
                      className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-8 items-center justify-center rounded-md transition-colors"
                    >
                      <Pencil aria-hidden="true" strokeWidth={1.8} className="size-4" />
                    </button>
                    <div ref={noteMenuRef} className="relative">
                      <button
                        type="button"
                        aria-label="More actions"
                        aria-haspopup="menu"
                        aria-expanded={noteMenuOpen}
                        onClick={() => setNoteMenuOpen((open) => !open)}
                        className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-8 items-center justify-center rounded-md transition-colors"
                      >
                        <MoreHorizontal aria-hidden="true" className="size-4" />
                      </button>
                      {noteMenuOpen && (
                        <div
                          role="menu"
                          className="bg-popover text-popover-foreground border-border absolute right-0 z-30 mt-1 w-48 rounded-md border p-1 shadow-md"
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setNoteMenuOpen(false);
                              void handleCopy(selectedNote.id);
                            }}
                            className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                          >
                            {copiedNoteId ? (
                              <Check aria-hidden="true" className="size-3.5" />
                            ) : (
                              <Copy aria-hidden="true" className="size-3.5" />
                            )}
                            Copy note ID
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setNoteMenuOpen(false);
                              void handleCopy(`${selectedNote.base}/${selectedNote.id}`);
                            }}
                            className="hover:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                          >
                            <Copy aria-hidden="true" className="size-3.5" />
                            Copy base / ID
                          </button>
                          <div role="separator" className="bg-border my-1 h-px" />
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setNoteMenuOpen(false);
                              actions.clearError();
                              setDeleteNoteTarget(selectedNote);
                            }}
                            className="text-destructive hover:bg-destructive/10 flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs"
                          >
                            <Trash2 aria-hidden="true" className="size-3.5" />
                            Delete note
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                {/* Note Title */}
                <h2 className="text-2xl leading-snug font-semibold tracking-tight">
                  {selectedNote.title || selectedNote.id}
                </h2>

                {/* Metadata row */}
                <div className="text-muted-foreground flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
                  <span className="inline-flex items-center gap-1.5 font-mono text-xs">
                    <ScopeIcon level={noteBase?.level ?? "global"} className="size-3.5 shrink-0" />
                    {selectedNote.base}
                  </span>
                  <span
                    className="inline-flex items-center gap-1.5"
                    title={formatKnowledgeTimestamp(
                      selectedNote.updated_at || selectedNote.created_at,
                    )}
                  >
                    <Clock aria-hidden="true" strokeWidth={1.8} className="size-3.5 shrink-0" />
                    {(() => {
                      const age = formatKnowledgeAge(
                        selectedNote.updated_at || selectedNote.created_at,
                      );
                      return age === "now" ? "Updated just now" : `Updated ${age} ago`;
                    })()}
                  </span>
                  {selectedNote.source &&
                    (isHttpUrl(selectedNote.source) ? (
                      <a
                        href={selectedNote.source}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="hover:text-foreground inline-flex max-w-xs items-center gap-1.5 truncate underline underline-offset-3"
                      >
                        <ExternalLink aria-hidden="true" className="size-3.5 shrink-0" />
                        <span className="truncate">{selectedNote.source}</span>
                      </a>
                    ) : (
                      <span className="inline-flex max-w-xs items-center gap-1.5 truncate font-mono text-xs">
                        <ExternalLink aria-hidden="true" className="size-3.5 shrink-0" />
                        <span className="truncate">{selectedNote.source}</span>
                      </span>
                    ))}
                  <span
                    title={
                      selectedNote.embedded
                        ? `Embedded (${selectedNote.chunks} ${selectedNote.chunks === 1 ? "chunk" : "chunks"}${selectedNote.model ? ` · ${selectedNote.model}` : ""})`
                        : "Not embedded yet — searchable by words only"
                    }
                    className={cn(
                      "inline-flex items-center gap-1.5 text-xs",
                      selectedNote.embedded ? "text-muted-foreground" : "text-warning",
                    )}
                  >
                    <Sparkles aria-hidden="true" className="size-3.5 shrink-0" />
                    {selectedNote.embedded ? "Embedded" : "Not embedded"}
                  </span>
                </div>

                {/* Tags */}
                {(selectedNote.tags ?? []).length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Tag aria-hidden="true" className="text-muted-foreground mr-0.5 size-3.5" />
                    {(selectedNote.tags ?? []).map((tag) => (
                      <span
                        key={tag}
                        className="bg-muted text-muted-foreground rounded-md px-2 py-0.5 font-mono text-xs"
                      >
                        {tag}
                      </span>
                    ))}
                  </div>
                )}

                <div className="bg-border h-px" />

                {/* Note Body */}
                <div className="text-foreground/90 max-w-[680px] text-[15px] leading-relaxed">
                  {selectedNote.body.trim() ? (
                    <ChatMarkdown>{selectedNote.body}</ChatMarkdown>
                  ) : (
                    <p className="text-muted-foreground italic">This note has no body.</p>
                  )}
                </div>
              </div>
            ) : (
              <div className="text-muted-foreground flex flex-1 flex-col items-start justify-center gap-3 p-4">
                <p className="text-foreground text-lg font-medium">No note selected</p>
                <p className="max-w-md text-sm leading-relaxed">
                  {activeBase
                    ? activeBase.level === "agent"
                      ? "This agent has no notes yet. Add one, or let the agent write its own while it works."
                      : "Pick a note from the list, or add a new note to this knowledge base."
                    : "Select a knowledge base or search across all bases."}
                </p>
                {activeBase && !isGlobalSearch && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => {
                      actions.clearError();
                      setNoteDialog({ mode: "create", baseId: activeBase.id });
                    }}
                  >
                    <Plus aria-hidden="true" className="size-3.5" />
                    New note
                  </Button>
                )}
              </div>
            )}
          </article>
        </>
      )}

      {/* Dialogs */}
      {noteDialog && (
        <NoteFormDialog
          mode={noteDialog.mode}
          baseId={noteDialog.mode === "create" ? noteDialog.baseId : noteDialog.note.base}
          baseLabel={labelForBase(
            baseById.get(noteDialog.mode === "create" ? noteDialog.baseId : noteDialog.note.base),
            noteDialog.mode === "create" ? noteDialog.baseId : noteDialog.note.base,
          )}
          note={noteDialog.mode === "edit" ? noteDialog.note : undefined}
          busy={actions.busy}
          error={actions.error}
          onCreate={async (input) => {
            const saved = await actions.addNote(input);
            if (!saved) return false;
            setSelectedNoteKey(`${saved.note.base || input.base}\0${saved.note.id}`);
            if (saved.embed_error) {
              setNotice(`Saved note, but embedding failed: ${saved.embed_error}`);
            }
            return true;
          }}
          onEdit={async (input) => {
            const saved = await actions.editNote(input);
            if (!saved) return false;
            setSelectedNoteKey(`${saved.note.base || input.base}\0${saved.note.id}`);
            if (saved.embed_error) {
              setNotice(`Saved changes, but embedding failed: ${saved.embed_error}`);
            }
            return true;
          }}
          onClose={() => setNoteDialog(null)}
        />
      )}

      {baseDialogLevel && (
        <BaseFormDialog
          defaultLevel={baseDialogLevel}
          projects={projectsQuery.data ?? []}
          agents={agentsQuery.data ?? []}
          providers={providers}
          busy={actions.busy}
          error={actions.error}
          onCreate={async (input) => {
            const next = await actions.createBase(input);
            if (!next) return false;
            openBase(input.base);
            return true;
          }}
          onClose={() => setBaseDialogLevel(null)}
        />
      )}

      {deleteBaseTarget && (
        <ConfirmDialog
          title={`Delete ${labelForBase(deleteBaseTarget)}?`}
          confirmLabel="Delete base"
          busy={actions.busy}
          error={actions.error}
          onConfirm={async () => {
            const removed = await actions.removeBase(deleteBaseTarget.id);
            if (!removed) return;
            setDeleteBaseTarget(null);
            if (selectedBaseId === deleteBaseTarget.id) {
              goHome();
            }
          }}
          onClose={() => setDeleteBaseTarget(null)}
        >
          This permanently deletes <span className="font-mono">{deleteBaseTarget.id}</span> and all{" "}
          {deleteBaseTarget.notes} {deleteBaseTarget.notes === 1 ? "note" : "notes"} inside it.
        </ConfirmDialog>
      )}

      {deleteNoteTarget && (
        <ConfirmDialog
          title={`Delete “${deleteNoteTarget.title || deleteNoteTarget.id}”?`}
          confirmLabel="Delete note"
          busy={actions.busy}
          error={actions.error}
          onConfirm={async () => {
            const next = await actions.removeNote(deleteNoteTarget.base, deleteNoteTarget.id);
            if (!next) return;
            setDeleteNoteTarget(null);
            setSelectedNoteKey(null);
            setMobilePane("notes");
          }}
          onClose={() => setDeleteNoteTarget(null)}
        >
          This permanently removes <span className="font-mono">{deleteNoteTarget.id}</span> from{" "}
          <span className="font-mono">{deleteNoteTarget.base}</span>.
        </ConfirmDialog>
      )}
    </main>
  );
}
