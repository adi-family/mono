import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";

import { Button, useLocalStorageState } from "@design-system/ui";

import { NotificationPopover } from "../components/NotificationPopover";
import { PageLoader } from "../components/PageLoader";

import { KnowledgeDialogs, type NoteDialogState } from "../components/knowledge/KnowledgeDialogs";
import { KnowledgeHomeView } from "../components/knowledge/KnowledgeHomeView";
import { KnowledgeNoteDetail } from "../components/knowledge/KnowledgeNoteDetail";
import { KnowledgeNotesPane } from "../components/knowledge/KnowledgeNotesPane";
import { KnowledgeSidebar } from "../components/knowledge/KnowledgeSidebar";
import { KnowledgeSimilarityView } from "../components/knowledge/KnowledgeSimilarityView";
import { useKnowledgeActions, type SearchMode } from "../components/knowledge/useKnowledgeActions";
import { useKnowledgeData } from "../components/knowledge/useKnowledgeData";
import { sourceName } from "../lib/app-chat-sources";
import { copyAdiRef } from "../lib/adi-refs";
import { copyText } from "../lib/copy-text";
import {
  baseDisplayName,
  type KnowledgeBaseDto,
  type KnowledgeLevel,
  type KnowledgeNoteDto,
} from "../lib/knowledge";
import {
  DEFAULT_SIMILARITY_THRESHOLD,
  SIMILARITY_COLOR_BY_KEY,
  SIMILARITY_SCOPE_KEY,
  SIMILARITY_TAB_KEY,
  SIMILARITY_THRESHOLD_KEY,
  similarityColorByCodec,
  similarityScopeCodec,
  similarityTabCodec,
  similarityThresholdCodec,
  type SimilarityMapColorBy,
  type SimilarityScope,
  type SimilarityTab,
} from "../lib/knowledge-similarity";
import { useKnowledgeSource } from "../lib/knowledge-source";
import { useLinkedMachine } from "../lib/linked-machine";

const NOTES_PAGE_SIZE = 200;

export function Knowledge() {
  const source = useLinkedMachine(useKnowledgeSource);
  // Another machine has its own knowledge bases: reset local selection when switching machines.
  return <KnowledgeWorkspace key={source ?? ""} source={source} />;
}

function KnowledgeWorkspace({ source }: { source?: string }) {
  const machine = source ? sourceName(source) : "this machine";
  const [searchParams, setSearchParams] = useSearchParams();
  const initialBase = searchParams.get("base");
  const initialNote = searchParams.get("note");
  const initialQuery = searchParams.get("q") ?? "";
  const initialViewParam = searchParams.get("view");
  const initialTabParam = searchParams.get("tab");

  const [view, setView] = useState<"home" | "base" | "similarity">(
    initialViewParam === "similarity" ? "similarity" : initialBase ? "base" : "home",
  );
  const [selectedBaseId, setSelectedBaseId] = useState<string | null>(initialBase);
  const [selectedNoteKey, setSelectedNoteKey] = useState<string | null>(
    initialBase && initialNote ? `${initialBase}\0${initialNote}` : null,
  );
  const [globalQuery, setGlobalQuery] = useState(initialQuery);
  const [baseQuery, setBaseQuery] = useState("");
  const [searchMode, setSearchMode] = useState<SearchMode>("semantic");
  const [notesLimit, setNotesLimit] = useState(NOTES_PAGE_SIZE);
  const [mobilePane, setMobilePane] = useState<"bases" | "notes" | "note">(
    initialNote
      ? "note"
      : initialBase || initialQuery || initialViewParam === "similarity"
        ? "notes"
        : "bases",
  );

  const [storedSimilarityScope, setStoredSimilarityScope] = useLocalStorageState<SimilarityScope>(
    SIMILARITY_SCOPE_KEY,
    "all",
    similarityScopeCodec,
  );
  const [similarityScopeState, setSimilarityScopeState] = useState<SimilarityScope>(() =>
    initialViewParam === "similarity" && initialBase ? "base" : storedSimilarityScope,
  );
  const setSimilarityScope = useCallback(
    (next: SimilarityScope) => {
      setSimilarityScopeState(next);
      setStoredSimilarityScope(next);
    },
    [setStoredSimilarityScope],
  );
  const similarityScope = similarityScopeState;

  const [similarityThreshold, setSimilarityThreshold] = useLocalStorageState<number>(
    SIMILARITY_THRESHOLD_KEY,
    DEFAULT_SIMILARITY_THRESHOLD,
    similarityThresholdCodec,
  );

  const [storedSimilarityTab, setStoredSimilarityTab] = useLocalStorageState<SimilarityTab>(
    SIMILARITY_TAB_KEY,
    "pairs",
    similarityTabCodec,
  );
  const [similarityTabState, setSimilarityTabState] = useState<SimilarityTab>(() =>
    initialTabParam === "map" || initialTabParam === "pairs"
      ? initialTabParam
      : storedSimilarityTab,
  );
  const setSimilarityTab = useCallback(
    (next: SimilarityTab) => {
      setSimilarityTabState(next);
      setStoredSimilarityTab(next);
    },
    [setStoredSimilarityTab],
  );
  const similarityTab = similarityTabState;

  const [similarityColorBy, setSimilarityColorBy] = useLocalStorageState<SimilarityMapColorBy>(
    SIMILARITY_COLOR_BY_KEY,
    "cluster",
    similarityColorByCodec,
  );

  const [noteDialog, setNoteDialog] = useState<NoteDialogState>(null);
  const [baseDialogLevel, setBaseDialogLevel] = useState<KnowledgeLevel | null>(null);
  const [deleteBaseTarget, setDeleteBaseTarget] = useState<KnowledgeBaseDto | null>(null);
  const [deleteNoteTarget, setDeleteNoteTarget] = useState<KnowledgeNoteDto | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** The base of a re-embed that has brought no report, as it was when that started. */
  const [reembedBase, setReembedBase] = useState<KnowledgeBaseDto | null>(null);
  const [reembedFailures, setReembedFailures] = useState<string | null>(null);

  const homeSearchRef = useRef<HTMLInputElement>(null);
  const globalResultsSearchRef = useRef<HTMLInputElement>(null);

  // Not among `actions`, whose progress and error a dialog shows as its own: one can open while a
  // re-embed runs.
  const reembeds = useKnowledgeActions(source);
  const actions = useKnowledgeActions(source, reembeds.busy ? reembedBase?.id : undefined);
  const busy = actions.busy || reembeds.busy;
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

  // Bidirectional URL sync: react to external searchParams changes (same-page cross-links,
  // browser Back/Forward) without overwriting them with stale state, and sync local changes back.
  const urlSearchStr = searchParams.toString();
  const lastSyncedUrlRef = useRef<string>(urlSearchStr);

  useEffect(() => {
    if (lastSyncedUrlRef.current !== urlSearchStr) {
      lastSyncedUrlRef.current = urlSearchStr;
      const urlBase = searchParams.get("base");
      const urlNote = searchParams.get("note");
      const urlQuery = searchParams.get("q") ?? "";
      const urlView = searchParams.get("view");
      const urlTab = searchParams.get("tab");

      if (urlQuery) {
        setGlobalQuery(urlQuery);
        setMobilePane("notes");
      } else if (urlView === "similarity") {
        setGlobalQuery("");
        setBaseQuery("");
        setView("similarity");
        if (urlTab === "map" || urlTab === "pairs") {
          setSimilarityTab(urlTab);
        }
        if (urlBase) {
          setSelectedBaseId(urlBase);
          setSimilarityScope("base");
        } else {
          setSimilarityScope("all");
        }
        setMobilePane("notes");
      } else if (urlBase) {
        setGlobalQuery("");
        setBaseQuery("");
        setView("base");
        setSelectedBaseId(urlBase);
        setSelectedNoteKey(urlNote ? `${urlBase}\0${urlNote}` : null);
        setNotesLimit(NOTES_PAGE_SIZE);
        setMobilePane(urlNote ? "note" : "notes");
      } else {
        setGlobalQuery("");
        setBaseQuery("");
        setView("home");
        setSelectedBaseId(null);
        setSelectedNoteKey(null);
        setMobilePane("bases");
      }
      return;
    }

    const next = new URLSearchParams();
    if (data.trimmedGlobal) {
      next.set("q", data.trimmedGlobal);
    } else if (view === "similarity") {
      next.set("view", "similarity");
      next.set("tab", similarityTab);
      if (similarityScope === "base" && selectedBaseId) {
        next.set("base", selectedBaseId);
      }
    } else if (view === "base" && selectedBaseId) {
      next.set("base", selectedBaseId);
      if (selectedNoteKey) {
        const [noteBase, noteId] = selectedNoteKey.split("\0");
        if (noteBase === selectedBaseId && noteId) {
          next.set("note", noteId);
        }
      }
    }
    const nextStr = next.toString();
    if (urlSearchStr !== nextStr) {
      lastSyncedUrlRef.current = nextStr;
      setSearchParams(next, { replace: true });
    }
  }, [
    urlSearchStr,
    searchParams,
    view,
    similarityTab,
    similarityScope,
    selectedBaseId,
    selectedNoteKey,
    data.trimmedGlobal,
    setSearchParams,
    setSimilarityTab,
    setSimilarityScope,
  ]);

  const goHome = useCallback(() => {
    setView("home");
    setGlobalQuery("");
    setBaseQuery("");
    setNotice(null);
    setMobilePane("bases");
  }, []);

  const openSimilarity = useCallback(
    (scopeBaseId?: string) => {
      setView("similarity");
      setGlobalQuery("");
      setBaseQuery("");
      setNotice(null);
      setMobilePane("notes");
      if (scopeBaseId) {
        setSelectedBaseId(scopeBaseId);
        setSimilarityScope("base");
      }
    },
    [setSimilarityScope],
  );

  const openBase = useCallback((baseId: string, noteId?: string | null) => {
    setView("base");
    setSelectedBaseId(baseId);
    setSelectedNoteKey(noteId ? `${baseId}\0${noteId}` : null);
    setGlobalQuery("");
    setBaseQuery("");
    setNotesLimit(NOTES_PAGE_SIZE);
    setNotice(null);
    setMobilePane(noteId ? "note" : "notes");
  }, []);

  const pickNote = useCallback((entryKey: string) => {
    setSelectedNoteKey(entryKey);
    setMobilePane("note");
  }, []);

  const labelForBase = useCallback(
    (base: KnowledgeBaseDto | null | undefined, fallbackId?: string): string => {
      if (base) return baseDisplayName(base, data.projectNames);
      return fallbackId || "Knowledge";
    },
    [data.projectNames],
  );

  async function handleReembed(base: KnowledgeBaseDto) {
    const label = labelForBase(base);
    setReembedBase(base);
    setReembedFailures(null);
    setNotice(null);
    const report = await reembeds.reembed(base.id);
    if (!report) return;
    setReembedBase(null);
    // An older machine answers over REST, which leaves an empty list out.
    const failed = report.failed ?? [];
    if (failed.length > 0) {
      setReembedFailures(
        `Embedded ${report.embedded} of ${report.scanned} notes in ${label} (${failed.length} failed). First failure: ${failed[0]}`,
      );
    } else if (report.embedded === 0) {
      setNotice(`All ${report.scanned} notes in ${label} are already up to date.`);
    } else {
      setNotice(
        `Embedded ${report.embedded} ${report.embedded === 1 ? "note" : "notes"} (${report.chunks} chunks).`,
      );
    }
  }

  // A re-embed that failed can have embedded notes before that, and a paired machine that was out
  // of time goes on with it. The page sees either only in how many notes of the base are still
  // stale. It reads the notes again once that has changed and once it is 0, and not at every
  // change, because a search shows no results while it runs again.
  const staleLeft = reembeds.busy ? undefined : data.baseById.get(reembedBase?.id ?? "")?.stale;
  const someEmbedded = staleLeft !== undefined && staleLeft !== reembedBase?.stale;
  const allEmbedded = staleLeft === 0;
  const { refreshNotes } = reembeds;
  useEffect(() => {
    if (someEmbedded && reembedBase) refreshNotes(reembedBase.id);
  }, [someEmbedded, allEmbedded, reembedBase, refreshNotes]);

  // This machine waits 30 seconds for a paired one, whose work goes on after that. The hook keeps no
  // status, so the words of `unreachable` in `crates/adi-app/src/node.rs` have to tell.
  const reembedLabel = labelForBase(reembedBase);
  const reembedError =
    reembeds.error === `${source} did not answer in time`
      ? `${reembeds.error}. It may still be re-embedding the notes in ${reembedLabel}.`
      : reembeds.error
        ? `Couldn’t re-embed the notes in ${reembedLabel}: ${reembeds.error}`
        : reembedFailures;

  return (
    <main
      data-region="knowledge-page"
      aria-label="Knowledge"
      className="bg-background text-foreground flex min-h-0 flex-1 overflow-hidden text-sm"
    >
      <KnowledgeSidebar
        isHome={data.isHome}
        isSimilarity={data.isSimilarity}
        isGlobalSearch={data.isGlobalSearch}
        mobileVisible={mobilePane === "bases" || data.isHome}
        totalNotes={data.totalNotes}
        grouped={data.grouped}
        activeBaseId={data.activeBase?.id ?? null}
        labelForBase={labelForBase}
        onGoHome={goHome}
        onOpenSimilarity={() => openSimilarity()}
        onOpenBase={(baseId) => openBase(baseId)}
        onNewBase={(level) => {
          actions.clearError();
          setBaseDialogLevel(level ?? "global");
        }}
      />

      {data.knowledgeQuery.isPending && !data.knowledgeQuery.data ? (
        <PageLoader label={`Loading knowledge on ${machine}…`} />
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
          baseCount={data.bases.length}
          totalNotes={data.totalNotes}
          loadedModel={data.loadedModel}
          globalQuery={globalQuery}
          searchMode={searchMode}
          homeSearchRef={homeSearchRef}
          onChangeGlobalQuery={(value) => {
            setGlobalQuery(value);
            if (value.trim()) setMobilePane("notes");
          }}
          onChangeSearchMode={setSearchMode}
          onNewBase={(level) => {
            actions.clearError();
            setBaseDialogLevel(level);
          }}
        />
      ) : data.isSimilarity ? (
        <KnowledgeSimilarityView
          source={source}
          mobileVisible={mobilePane !== "bases"}
          bases={data.bases}
          baseById={data.baseById}
          activeBase={data.activeBase}
          scope={similarityScope}
          tab={similarityTab}
          threshold={similarityThreshold}
          colorBy={similarityColorBy}
          labelForBase={labelForBase}
          onBackToBases={() => setMobilePane("bases")}
          onChangeScope={setSimilarityScope}
          onSelectScopedBase={(baseId) => setSelectedBaseId(baseId)}
          onChangeTab={setSimilarityTab}
          onChangeThreshold={setSimilarityThreshold}
          onChangeColorBy={setSimilarityColorBy}
          onOpenNote={(baseId, noteId) => openBase(baseId, noteId)}
          onEditNote={(note) => {
            actions.clearError();
            setNoteDialog({ mode: "edit", note });
          }}
          onDeleteNote={(note) => {
            actions.clearError();
            setDeleteNoteTarget(note);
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
            busy={busy}
            labelForBase={labelForBase}
            onBackToBases={() => setMobilePane("bases")}
            onChangeGlobalQuery={setGlobalQuery}
            onChangeBaseQuery={setBaseQuery}
            onChangeSearchMode={setSearchMode}
            onReembed={(base) => void handleReembed(base)}
            onOpenBaseSimilarity={(base) => openSimilarity(base.id)}
            onNewNote={(baseId) => {
              actions.clearError();
              setNoteDialog({ mode: "create", baseId });
            }}
            onCopyBaseRef={(base) =>
              void copyAdiRef({
                kind: "knowledge",
                base: base.id,
                ...(source ? { source } : {}),
                label: labelForBase(base, base.id),
              })
            }
            onCopyBaseId={(baseId) => void copyText(baseId)}
            onDeleteBase={(base) => {
              actions.clearError();
              setDeleteBaseTarget(base);
            }}
            onPickNote={pickNote}
            onLoadMore={() => setNotesLimit((current) => current + NOTES_PAGE_SIZE)}
          />

          <KnowledgeNoteDetail
            source={source}
            mobileVisible={mobilePane === "note"}
            selectedNote={data.selectedNote}
            noteBase={data.noteBase}
            activeBase={data.activeBase}
            baseById={data.baseById}
            isGlobalSearch={data.isGlobalSearch}
            similarityScope={similarityScope}
            busy={busy}
            labelForBase={labelForBase}
            onChangeSimilarityScope={setSimilarityScope}
            onBackToNotes={() => setMobilePane("notes")}
            onOpenBase={(baseId, noteId) => openBase(baseId, noteId)}
            onOpenSimilarity={() => openSimilarity()}
            onReembed={(base) => void handleReembed(base)}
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
        source={source}
        noteDialog={noteDialog}
        baseDialogLevel={baseDialogLevel}
        deleteBaseTarget={deleteBaseTarget}
        deleteNoteTarget={deleteNoteTarget}
        baseById={data.baseById}
        projects={data.projects}
        agents={data.agents}
        providers={data.providers}
        similarityScope={similarityScope}
        busy={actions.busy}
        error={actions.error}
        labelForBase={labelForBase}
        onChangeSimilarityScope={setSimilarityScope}
        onOpenExistingNote={(baseId, noteId) => openBase(baseId, noteId)}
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

      {/* Here and not in a view: a re-embed can end in any of them, and two popovers would overlap. */}
      <NotificationPopover
        notice={notice}
        error={reembedError}
        noticeSlot="knowledge-notice"
        errorSlot="knowledge-error"
        onDismissNotice={() => setNotice(null)}
        onDismissError={() => {
          reembeds.clearError();
          setReembedFailures(null);
        }}
      />
    </main>
  );
}
