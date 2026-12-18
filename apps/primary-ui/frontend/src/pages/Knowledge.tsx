import { useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { useSearchParams } from "react-router-dom";

import { Button } from "@design-system/ui";

import { KnowledgeDialogs, type NoteDialogState } from "../components/knowledge/KnowledgeDialogs";
import { KnowledgeHomeView } from "../components/knowledge/KnowledgeHomeView";
import { KnowledgeNoteDetail } from "../components/knowledge/KnowledgeNoteDetail";
import { KnowledgeNotesPane } from "../components/knowledge/KnowledgeNotesPane";
import { KnowledgeSidebar } from "../components/knowledge/KnowledgeSidebar";
import { useKnowledgeActions, type SearchMode } from "../components/knowledge/useKnowledgeActions";
import { useKnowledgeData } from "../components/knowledge/useKnowledgeData";
import { sourceName } from "../lib/app-chat-sources";
import { copyText } from "../lib/copy-text";
import {
  baseDisplayName,
  type KnowledgeBaseDto,
  type KnowledgeLevel,
  type KnowledgeNoteDto,
} from "../lib/knowledge";
import { useKnowledgeSource } from "../lib/knowledge-source";

const NOTES_PAGE_SIZE = 200;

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

  const [noteDialog, setNoteDialog] = useState<NoteDialogState>(null);
  const [baseDialogLevel, setBaseDialogLevel] = useState<KnowledgeLevel | null>(null);
  const [deleteBaseTarget, setDeleteBaseTarget] = useState<KnowledgeBaseDto | null>(null);
  const [deleteNoteTarget, setDeleteNoteTarget] = useState<KnowledgeNoteDto | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const homeSearchRef = useRef<HTMLInputElement>(null);
  const globalResultsSearchRef = useRef<HTMLInputElement>(null);

  const actions = useKnowledgeActions(source);
  const data = useKnowledgeData({
    source,
    view,
    selectedBaseId,
    selectedNoteKey,
    globalQuery,
    baseQuery,
    searchMode,
    notesLimit,
  });

  useEffect(() => {
    document.title = "Knowledge — ADI";
  }, []);

  // Cmd/Ctrl+K jumps to or focuses global search.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (data.isGlobalSearch) {
          globalResultsSearchRef.current?.focus();
          globalResultsSearchRef.current?.select();
        } else if (data.isHome) {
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
  }, [data.isHome, data.isGlobalSearch]);

  // Keep URL search params synchronized without polluting browser history on every keystroke.
  useEffect(() => {
    const next = new URLSearchParams();
    if (data.trimmedGlobal) {
      next.set("q", data.trimmedGlobal);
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
  }, [view, selectedBaseId, selectedNoteKey, data.trimmedGlobal, searchParams, setSearchParams]);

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
    setMobilePane(noteId ? "note" : "notes");
  }

  function pickNote(entryKey: string) {
    setSelectedNoteKey(entryKey);
    setMobilePane("note");
  }

  function labelForBase(base: KnowledgeBaseDto | null | undefined, fallbackId?: string): string {
    if (base) return baseDisplayName(base, data.projectNames);
    return fallbackId || "Knowledge";
  }

  async function handleReembed(base: KnowledgeBaseDto) {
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

  return (
    <main
      data-region="knowledge-page"
      aria-label="Knowledge"
      className="bg-background text-foreground flex min-h-0 flex-1 overflow-hidden text-sm"
    >
      <KnowledgeSidebar
        isHome={data.isHome}
        isGlobalSearch={data.isGlobalSearch}
        mobileVisible={mobilePane === "bases" || data.isHome}
        totalNotes={data.totalNotes}
        grouped={data.grouped}
        activeBaseId={data.activeBase?.id ?? null}
        labelForBase={labelForBase}
        onGoHome={goHome}
        onOpenBase={(baseId) => openBase(baseId)}
        onNewBase={() => {
          actions.clearError();
          setBaseDialogLevel("global");
        }}
      />

      {data.knowledgeQuery.isPending && !data.knowledgeQuery.data ? (
        <div
          role="status"
          className="text-muted-foreground flex flex-1 items-center justify-center gap-2 p-10 text-sm"
        >
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
          Loading knowledge on {machine}…
        </div>
      ) : data.knowledgeQuery.isError && !data.knowledgeQuery.data ? (
        <div className="flex flex-1 items-center justify-center p-8">
          <div role="alert" className="max-w-md rounded-xl border p-6">
            <p className="font-medium">Couldn’t load knowledge on {machine}.</p>
            <p className="text-muted-foreground mt-1 text-sm">
              {data.knowledgeQuery.error instanceof Error
                ? data.knowledgeQuery.error.message
                : "The request failed."}
            </p>
            <Button
              type="button"
              variant="outline"
              className="mt-4"
              onClick={() => void data.knowledgeQuery.refetch()}
            >
              Try again
            </Button>
          </div>
        </div>
      ) : data.isHome ? (
        <KnowledgeHomeView
          bases={data.bases}
          grouped={data.grouped}
          projectNames={data.projectNames}
          totalNotes={data.totalNotes}
          totalStale={data.totalStale}
          loadedModel={data.loadedModel}
          globalQuery={globalQuery}
          searchMode={searchMode}
          homeSearchRef={homeSearchRef}
          labelForBase={labelForBase}
          onChangeGlobalQuery={(value) => {
            setGlobalQuery(value);
            if (value.trim()) setMobilePane("notes");
          }}
          onChangeSearchMode={setSearchMode}
          onOpenBase={(baseId) => openBase(baseId)}
          onNewBase={(level) => {
            actions.clearError();
            setBaseDialogLevel(level);
          }}
        />
      ) : (
        <>
          <KnowledgeNotesPane
            mobileVisible={mobilePane === "notes"}
            isGlobalSearch={data.isGlobalSearch}
            trimmedGlobal={data.trimmedGlobal}
            globalQuery={globalQuery}
            globalResultsSearchRef={globalResultsSearchRef}
            globalResultBaseCount={data.globalResultBaseCount}
            globalSearchSemantic={data.globalSearchSemantic}
            activeBase={data.activeBase}
            baseById={data.baseById}
            baseQuery={baseQuery}
            trimmedBaseQuery={data.trimmedBaseQuery}
            searchMode={searchMode}
            isSearching={data.isSearching}
            activeSearchError={data.activeSearchError}
            notesPending={data.notesQuery.isPending && !data.notesQuery.data}
            notesError={data.notesQuery.isError ? data.notesQuery.error : null}
            baseNotesLoadedCount={data.baseNotesLoadedCount}
            visibleEntries={data.visibleEntries}
            selectedEntryKey={data.selectedEntry?.key ?? null}
            notice={notice}
            busy={actions.busy}
            labelForBase={labelForBase}
            onBackToBases={() => setMobilePane("bases")}
            onChangeGlobalQuery={setGlobalQuery}
            onChangeBaseQuery={setBaseQuery}
            onChangeSearchMode={setSearchMode}
            onReembed={(base) => void handleReembed(base)}
            onNewNote={(baseId) => {
              actions.clearError();
              setNoteDialog({ mode: "create", baseId });
            }}
            onCopyBaseId={(baseId) => void copyText(baseId)}
            onDeleteBase={(base) => {
              actions.clearError();
              setDeleteBaseTarget(base);
            }}
            onDismissNotice={() => setNotice(null)}
            onPickNote={pickNote}
            onLoadMore={() => setNotesLimit((current) => current + NOTES_PAGE_SIZE)}
          />

          <KnowledgeNoteDetail
            mobileVisible={mobilePane === "note"}
            selectedNote={data.selectedNote}
            noteBase={data.noteBase}
            activeBase={data.activeBase}
            isGlobalSearch={data.isGlobalSearch}
            labelForBase={labelForBase}
            onBackToNotes={() => setMobilePane("notes")}
            onOpenBase={(baseId, noteId) => openBase(baseId, noteId)}
            onEditNote={(note) => {
              actions.clearError();
              setNoteDialog({ mode: "edit", note });
            }}
            onDeleteNote={(note) => {
              actions.clearError();
              setDeleteNoteTarget(note);
            }}
            onNewNote={(baseId) => {
              actions.clearError();
              setNoteDialog({ mode: "create", baseId });
            }}
          />
        </>
      )}

      <KnowledgeDialogs
        noteDialog={noteDialog}
        baseDialogLevel={baseDialogLevel}
        deleteBaseTarget={deleteBaseTarget}
        deleteNoteTarget={deleteNoteTarget}
        baseById={data.baseById}
        projects={data.projects}
        agents={data.agents}
        providers={data.providers}
        busy={actions.busy}
        error={actions.error}
        labelForBase={labelForBase}
        onCreateNote={async (input) => {
          const saved = await actions.addNote(input);
          if (!saved) return false;
          setSelectedNoteKey(`${saved.note.base || input.base}\0${saved.note.id}`);
          if (saved.embed_error) {
            setNotice(`Saved note, but embedding failed: ${saved.embed_error}`);
          }
          return true;
        }}
        onEditNote={async (input) => {
          const saved = await actions.editNote(input);
          if (!saved) return false;
          setSelectedNoteKey(`${saved.note.base || input.base}\0${saved.note.id}`);
          if (saved.embed_error) {
            setNotice(`Saved changes, but embedding failed: ${saved.embed_error}`);
          }
          return true;
        }}
        onCloseNoteDialog={() => setNoteDialog(null)}
        onCreateBase={async (input) => {
          const next = await actions.createBase(input);
          if (!next) return false;
          openBase(input.base);
          return true;
        }}
        onCloseBaseDialog={() => setBaseDialogLevel(null)}
        onConfirmDeleteBase={async (target) => {
          const removed = await actions.removeBase(target.id);
          if (!removed) return;
          setDeleteBaseTarget(null);
          if (selectedBaseId === target.id) goHome();
        }}
        onCloseDeleteBase={() => setDeleteBaseTarget(null)}
        onConfirmDeleteNote={async (target) => {
          const next = await actions.removeNote(target.base, target.id);
          if (!next) return;
          setDeleteNoteTarget(null);
          setSelectedNoteKey(null);
          setMobilePane("notes");
        }}
        onCloseDeleteNote={() => setDeleteNoteTarget(null)}
      />
    </main>
  );
}
