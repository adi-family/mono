import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";

import { Button, useLocalStorageState } from "@design-system/ui";

import { NotificationPopover } from "../components/NotificationPopover";
import { PageLoader } from "../components/PageLoader";

import {
  KnowledgeDialogs,
  type BaseDialogState,
  type NoteDialogState,
} from "../components/knowledge/KnowledgeDialogs";
import { KnowledgeHomeView } from "../components/knowledge/KnowledgeHomeView";
import { KnowledgeNoteDetail } from "../components/knowledge/KnowledgeNoteDetail";
import { KnowledgeNotesPane } from "../components/knowledge/KnowledgeNotesPane";
import { KnowledgeSidebar } from "../components/knowledge/KnowledgeSidebar";
import { KnowledgeSimilarityView } from "../components/knowledge/KnowledgeSimilarityView";
import { useKnowledgeActions, type SearchMode } from "../components/knowledge/useKnowledgeActions";
import { useKnowledgeData } from "../components/knowledge/useKnowledgeData";
import { hasSource, routeNode, sourceKey, sourceName } from "../lib/app-chat-sources";
import { copyAdiRef } from "../lib/adi-refs";
import { copyText } from "../lib/copy-text";
import {
  baseDisplayName,
  parseScopedNoteKey,
  scopedBaseKey,
  scopedNoteKey,
  type KnowledgeBaseDto,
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
import { useKnowledgeSources } from "../lib/knowledge-source";
import { useLinkedMachineSources } from "../lib/linked-machine";

const NOTES_PAGE_SIZE = 200;
const emptyBaseMap: ReadonlyMap<string, KnowledgeBaseDto> = new Map();

export function Knowledge() {
  const { sources, sourceList, linkedSource } = useLinkedMachineSources(useKnowledgeSources);
  const multiSource = sourceList.length > 1;
  const machineLabel =
    sourceList.length === 1
      ? sourceList[0]
        ? sourceName(sourceList[0])
        : "this machine"
      : `${sourceList.length} machines`;

  const [searchParams, setSearchParams] = useSearchParams();
  const initialBase = searchParams.get("base");
  const initialNote = searchParams.get("note");
  const initialQuery = searchParams.get("q") ?? "";
  const initialViewParam = searchParams.get("view");
  const initialTabParam = searchParams.get("tab");
  const initialNode = routeNode(searchParams.get("node"));

  const [view, setView] = useState<"home" | "base" | "similarity">(
    initialViewParam === "similarity" ? "similarity" : initialBase ? "base" : "home",
  );
  const [selectedBaseKey, setSelectedBaseKey] = useState<string | null>(() =>
    initialBase ? scopedBaseKey(initialNode, initialBase) : null,
  );
  const [selectedNoteKey, setSelectedNoteKey] = useState<string | null>(() =>
    initialBase && initialNote ? scopedNoteKey(initialNode, initialBase, initialNote) : null,
  );
  const [similaritySource, setSimilaritySource] = useState<string | undefined>(
    () => initialNode ?? sourceList[0],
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
  const [baseDialog, setBaseDialog] = useState<BaseDialogState>(null);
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
  const reembeds = useKnowledgeActions();
  const reembedKey =
    reembeds.busy && reembedBase ? scopedBaseKey(reembedBase.node, reembedBase.id) : undefined;
  const actions = useKnowledgeActions(reembedKey);
  const busy = actions.busy || reembeds.busy;
  const data = useKnowledgeData({
    sourceList,
    preferredSource: linkedSource,
    view,
    selectedBaseKey,
    selectedNoteKey,
    globalQuery,
    baseQuery,
    searchMode,
    notesLimit,
  });

  // Keep similaritySource pointing at a currently selected machine.
  const effectiveSimilaritySource = hasSource(sources, similaritySource)
    ? similaritySource
    : sourceList[0];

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
      const urlNode = routeNode(searchParams.get("node"));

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
        if (urlNode) setSimilaritySource(urlNode);
        if (urlBase) {
          setSelectedBaseKey(scopedBaseKey(urlNode, urlBase));
          setSimilarityScope("base");
        } else {
          setSimilarityScope("all");
        }
        setMobilePane("notes");
      } else if (urlBase) {
        setGlobalQuery("");
        setBaseQuery("");
        setView("base");
        setSelectedBaseKey(scopedBaseKey(urlNode, urlBase));
        setSelectedNoteKey(urlNote ? scopedNoteKey(urlNode, urlBase, urlNote) : null);
        setNotesLimit(NOTES_PAGE_SIZE);
        setMobilePane(urlNote ? "note" : "notes");
      } else {
        setGlobalQuery("");
        setBaseQuery("");
        setView("home");
        setSelectedBaseKey(null);
        setSelectedNoteKey(null);
        setMobilePane("bases");
      }
      return;
    }

    const next = new URLSearchParams();
    if (data.trimmedGlobal) {
      next.set("q", data.trimmedGlobal);
      if (linkedSource && hasSource(sources, linkedSource)) {
        next.set("node", linkedSource);
      }
    } else if (view === "similarity") {
      next.set("view", "similarity");
      next.set("tab", similarityTab);
      if (similarityScope === "base" && data.activeBase) {
        next.set("base", data.activeBase.id);
        if (data.activeBase.node) next.set("node", data.activeBase.node);
      } else if (effectiveSimilaritySource) {
        next.set("node", effectiveSimilaritySource);
      }
    } else if (view === "base" && selectedBaseKey) {
      const targetBase = data.baseByKey.get(selectedBaseKey);
      const sep = selectedBaseKey.indexOf("\0");
      const parsedNode = sep === -1 ? undefined : selectedBaseKey.slice(0, sep);
      const parsedBaseId = sep === -1 ? selectedBaseKey : selectedBaseKey.slice(sep + 1);
      const node = targetBase ? targetBase.node : parsedNode;
      const baseId = targetBase ? targetBase.id : parsedBaseId;
      // If the user unchecked this base's machine, switch to the active fallback base instead.
      if (node && !hasSource(sources, node)) {
        if (data.activeBase) {
          next.set("base", data.activeBase.id);
          if (data.activeBase.node) next.set("node", data.activeBase.node);
        }
      } else {
        next.set("base", baseId);
        if (node) next.set("node", node);
        if (selectedNoteKey) {
          const parsedNote = parseScopedNoteKey(selectedNoteKey);
          if (parsedNote.node === node && parsedNote.baseId === baseId && parsedNote.noteId) {
            next.set("note", parsedNote.noteId);
          }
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
    effectiveSimilaritySource,
    selectedBaseKey,
    selectedNoteKey,
    data.trimmedGlobal,
    data.baseByKey,
    data.activeBase,
    linkedSource,
    sources,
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
    (scopeBase?: KnowledgeBaseDto) => {
      setView("similarity");
      setGlobalQuery("");
      setBaseQuery("");
      setNotice(null);
      setMobilePane("notes");
      if (scopeBase) {
        setSelectedBaseKey(scopedBaseKey(scopeBase.node, scopeBase.id));
        setSimilaritySource(scopeBase.node);
        setSimilarityScope("base");
      }
    },
    [setSimilarityScope],
  );

  const openBase = useCallback(
    (node: string | undefined, baseId: string, noteId?: string | null) => {
      setView("base");
      setSelectedBaseKey(scopedBaseKey(node, baseId));
      setSelectedNoteKey(noteId ? scopedNoteKey(node, baseId, noteId) : null);
      setGlobalQuery("");
      setBaseQuery("");
      setNotesLimit(NOTES_PAGE_SIZE);
      setNotice(null);
      setMobilePane(noteId ? "note" : "notes");
    },
    [],
  );

  const pickNote = useCallback((entryKey: string) => {
    setSelectedNoteKey(entryKey);
    setMobilePane("note");
  }, []);

  const labelForBase = useCallback(
    (base: KnowledgeBaseDto | null | undefined, fallbackId?: string): string => {
      if (base) {
        const names = data.projectNamesBySource.get(sourceKey(base.node));
        return baseDisplayName(base, names);
      }
      return fallbackId || "Knowledge";
    },
    [data.projectNamesBySource],
  );

  async function handleReembed(base: KnowledgeBaseDto) {
    const label = labelForBase(base);
    setReembedBase(base);
    setReembedFailures(null);
    setNotice(null);
    const report = await reembeds.reembed(base.node, base.id);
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
  const reembedLookupKey = reembedBase ? scopedBaseKey(reembedBase.node, reembedBase.id) : "";
  const staleLeft = reembeds.busy ? undefined : data.baseByKey.get(reembedLookupKey)?.stale;
  const someEmbedded = staleLeft !== undefined && staleLeft !== reembedBase?.stale;
  const allEmbedded = staleLeft === 0;
  const { refreshNotes } = reembeds;
  useEffect(() => {
    if (someEmbedded && reembedBase) refreshNotes(reembedBase.node, reembedBase.id);
  }, [someEmbedded, allEmbedded, reembedBase, refreshNotes]);

  // This machine waits 30 seconds for a paired one, whose work goes on after that. The hook keeps no
  // status, so the words of `unreachable` in `crates/adi-app/src/node.rs` have to tell.
  const reembedLabel = labelForBase(reembedBase);
  const reembedSource = reembedBase?.node;
  const reembedError =
    reembedSource && reembeds.error === `${reembedSource} did not answer in time`
      ? `${reembeds.error}. It may still be re-embedding the notes in ${reembedLabel}.`
      : reembeds.error
        ? `Couldn’t re-embed the notes in ${reembedLabel}: ${reembeds.error}`
        : reembedFailures;

  const noteDetailBaseById = useMemo(
    () => data.baseByIdBySource.get(sourceKey(data.noteSource)) ?? emptyBaseMap,
    [data.baseByIdBySource, data.noteSource],
  );

  const defaultNewBaseSource =
    data.activeBase && hasSource(sources, data.activeBase.node)
      ? data.activeBase.node
      : sourceList[0];

  const partialFailureSummary =
    data.sourceFailures.length === 1
      ? `Couldn’t load knowledge from ${data.sourceFailures[0].machine}: ${data.sourceFailures[0].message}`
      : `Couldn’t load knowledge from ${data.sourceFailures.map((f) => f.machine).join(", ")}.`;

  return (
    <main
      data-region="knowledge-page"
      aria-label="Knowledge"
      className="bg-background text-foreground flex min-h-0 flex-1 overflow-hidden text-sm"
    >
      <KnowledgeSidebar
        multiSource={multiSource}
        isHome={data.isHome}
        isSimilarity={data.isSimilarity}
        isGlobalSearch={data.isGlobalSearch}
        mobileVisible={mobilePane === "bases" || data.isHome}
        totalNotes={data.totalNotes}
        grouped={data.grouped}
        activeBaseKey={
          data.activeBase ? scopedBaseKey(data.activeBase.node, data.activeBase.id) : null
        }
        labelForBase={labelForBase}
        onGoHome={goHome}
        onOpenSimilarity={() => openSimilarity()}
        onOpenBase={(base) => openBase(base.node, base.id)}
        onNewBase={(level) => {
          actions.clearError();
          setBaseDialog({ level: level ?? "global", source: defaultNewBaseSource });
        }}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {data.anyData && data.sourceFailures.length > 0 && (
          <div
            role="alert"
            data-slot="knowledge-source-error"
            className="border-destructive/30 bg-destructive/10 text-destructive flex shrink-0 items-center justify-between gap-3 border-b px-5 py-2 text-xs lg:px-6"
          >
            <span className="min-w-0 truncate">{partialFailureSummary}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-6 shrink-0 px-2 text-[11px]"
              onClick={data.retryFailedKnowledge}
            >
              Try again
            </Button>
          </div>
        )}

        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          {data.allPending ? (
            <PageLoader label={`Loading knowledge on ${machineLabel}…`} />
          ) : data.allErrored ? (
            <div className="flex flex-1 items-center justify-center p-8">
              <div role="alert" className="max-w-md rounded-xl border p-6">
                <p className="font-medium">Couldn’t load knowledge on {machineLabel}.</p>
                <p className="text-muted-foreground mt-1 text-sm">
                  {data.firstError instanceof Error
                    ? data.firstError.message
                    : "The request failed."}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  className="mt-4"
                  onClick={data.retryFailedKnowledge}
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
                setBaseDialog({ level, source: defaultNewBaseSource });
              }}
            />
          ) : data.isSimilarity ? (
            <KnowledgeSimilarityView
              source={effectiveSimilaritySource}
              sourceList={sourceList}
              mobileVisible={mobilePane !== "bases"}
              bases={data.bases}
              baseByIdBySource={data.baseByIdBySource}
              activeBase={data.activeBase}
              scope={similarityScope}
              tab={similarityTab}
              threshold={similarityThreshold}
              colorBy={similarityColorBy}
              labelForBase={labelForBase}
              onBackToBases={() => setMobilePane("bases")}
              onChangeSource={setSimilaritySource}
              onChangeScope={setSimilarityScope}
              onSelectScopedBase={(baseKey) => {
                setSelectedBaseKey(baseKey);
                const chosen = data.baseByKey.get(baseKey);
                if (chosen) setSimilaritySource(chosen.node);
              }}
              onChangeTab={setSimilarityTab}
              onChangeThreshold={setSimilarityThreshold}
              onChangeColorBy={setSimilarityColorBy}
              onOpenNote={(node, baseId, noteId) => openBase(node, baseId, noteId)}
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
                multiSource={multiSource}
                mobileVisible={mobilePane === "notes"}
                isGlobalSearch={data.isGlobalSearch}
                trimmedGlobal={data.trimmedGlobal}
                globalQuery={globalQuery}
                globalResultsSearchRef={globalResultsSearchRef}
                globalResultBaseCount={data.globalResultBaseCount}
                globalSearchSemantic={data.globalSearchSemantic}
                activeBase={data.activeBase}
                baseByKey={data.baseByKey}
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
                onOpenBaseSimilarity={(base) => openSimilarity(base)}
                onNewNote={(base) => {
                  actions.clearError();
                  setNoteDialog({ mode: "create", source: base.node, baseId: base.id });
                }}
                onCopyBaseRef={(base) =>
                  void copyAdiRef({
                    kind: "knowledge",
                    base: base.id,
                    ...(base.node ? { source: base.node } : {}),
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
                source={data.noteSource}
                multiSource={multiSource}
                mobileVisible={mobilePane === "note"}
                selectedNote={data.selectedNote}
                noteBase={data.noteBase}
                activeBase={data.activeBase}
                baseById={noteDetailBaseById}
                isGlobalSearch={data.isGlobalSearch}
                similarityScope={similarityScope}
                busy={busy}
                labelForBase={labelForBase}
                onChangeSimilarityScope={setSimilarityScope}
                onBackToNotes={() => setMobilePane("notes")}
                onOpenBase={(node, baseId, noteId) => openBase(node, baseId, noteId)}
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
                onNewNote={(base) => {
                  actions.clearError();
                  setNoteDialog({ mode: "create", source: base.node, baseId: base.id });
                }}
              />
            </>
          )}
        </div>
      </div>

      <KnowledgeDialogs
        availableSources={sourceList}
        noteDialog={noteDialog}
        baseDialog={baseDialog}
        deleteBaseTarget={deleteBaseTarget}
        deleteNoteTarget={deleteNoteTarget}
        baseByIdBySource={data.baseByIdBySource}
        projectsBySource={data.projectsBySource}
        agentsBySource={data.agentsBySource}
        providersBySource={data.providersBySource}
        similarityScope={similarityScope}
        busy={actions.busy}
        error={actions.error}
        labelForBase={labelForBase}
        onChangeSimilarityScope={setSimilarityScope}
        onOpenExistingNote={(node, baseId, noteId) => openBase(node, baseId, noteId)}
        onCreateNote={async (targetSource, input) => {
          const saved = await actions.addNote(targetSource, input);
          if (!saved) return false;
          setSelectedNoteKey(
            scopedNoteKey(targetSource, saved.note.base || input.base, saved.note.id),
          );
          if (saved.embed_error) {
            setNotice(`Saved note, but embedding failed: ${saved.embed_error}`);
          }
          return true;
        }}
        onEditNote={async (targetSource, input) => {
          const saved = await actions.editNote(targetSource, input);
          if (!saved) return false;
          setSelectedNoteKey(
            scopedNoteKey(targetSource, saved.note.base || input.base, saved.note.id),
          );
          if (saved.embed_error) {
            setNotice(`Saved changes, but embedding failed: ${saved.embed_error}`);
          }
          return true;
        }}
        onCloseNoteDialog={() => setNoteDialog(null)}
        onChangeBaseDialogSource={(nextSource) =>
          setBaseDialog((current) => (current ? { ...current, source: nextSource } : null))
        }
        onCreateBase={async (targetSource, input) => {
          const next = await actions.createBase(targetSource, input);
          if (!next) return false;
          openBase(targetSource, input.base);
          return true;
        }}
        onCloseBaseDialog={() => setBaseDialog(null)}
        onConfirmDeleteBase={async (target) => {
          const removed = await actions.removeBase(target.node, target.id);
          if (!removed) return;
          setDeleteBaseTarget(null);
          if (selectedBaseKey === scopedBaseKey(target.node, target.id)) goHome();
        }}
        onCloseDeleteBase={() => setDeleteBaseTarget(null)}
        onConfirmDeleteNote={async (target) => {
          const next = await actions.removeNote(target.node, target.base, target.id);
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
