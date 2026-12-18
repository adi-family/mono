import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";

import { KnowledgeDocument } from "../../graphql/generated/graphql";
import {
  buildProjectNameMap,
  filterNotesLocally,
  groupKnowledgeBases,
  knowledgeAgentsKey,
  knowledgeKey,
  knowledgeNotesKey,
  knowledgeProjectsKey,
  knowledgeSearchKey,
  loadKnowledge,
  loadKnowledgeAgents,
  loadKnowledgeNotes,
  loadKnowledgeProjects,
  mapKnowledgeState,
  searchKnowledge,
  type KnowledgeHitDto,
} from "../../lib/knowledge";
import { useLiveGraphql } from "../../lib/live-ws";
import type { VisibleKnowledgeEntry } from "./KnowledgeNotesPane";
import { useDebouncedValue, type SearchMode } from "./useKnowledgeActions";

export function useKnowledgeData(params: {
  source?: string;
  view: "home" | "base" | "similarity";
  selectedBaseId: string | null;
  selectedNoteKey: string | null;
  globalQuery: string;
  baseQuery: string;
  searchMode: SearchMode;
  notesLimit: number;
}) {
  const {
    source,
    view,
    selectedBaseId,
    selectedNoteKey,
    globalQuery,
    baseQuery,
    searchMode,
    notesLimit,
  } = params;

  const liveKnowledge = useLiveGraphql({
    source,
    document: KnowledgeDocument,
    queryKey: knowledgeKey(source),
    transform: mapKnowledgeState,
  });

  const knowledgeQuery = useQuery({
    queryKey: knowledgeKey(source),
    queryFn: loadKnowledge(source),
    refetchInterval: liveKnowledge ? false : source ? 30000 : 15000,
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
  const isSimilarity = view === "similarity" && !isGlobalSearch;
  const isHome = view === "home" && !isGlobalSearch;

  const debouncedGlobalQuery = useDebouncedValue(trimmedGlobal, searchMode === "text" ? 180 : 350);
  const trimmedBaseQuery = baseQuery.trim();
  const debouncedBaseQuery = useDebouncedValue(trimmedBaseQuery, searchMode === "text" ? 180 : 350);

  const activeBase = useMemo(() => {
    if (selectedBaseId && baseById.has(selectedBaseId)) {
      return baseById.get(selectedBaseId)!;
    }
    return bases[0] ?? null;
  }, [selectedBaseId, baseById, bases]);

  const notesQuery = useQuery({
    queryKey: knowledgeNotesKey(source, activeBase?.id ?? "", notesLimit),
    queryFn: loadKnowledgeNotes(source, activeBase?.id ?? "", notesLimit),
    enabled: !isHome && !isSimilarity && !isGlobalSearch && Boolean(activeBase?.id),
    retry: false,
  });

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

  const baseNotesLoaded = notesQuery.data?.notes ?? [];
  const shouldUseServerBaseSearch =
    !isGlobalSearch &&
    !isHome &&
    !isSimilarity &&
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

  const visibleEntries: VisibleKnowledgeEntry[] = useMemo(() => {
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

  const activeSearchError = isGlobalSearch
    ? globalSearchQuery.error
    : shouldUseServerBaseSearch
      ? baseSearchQuery.error
      : null;

  const isSearching =
    (isGlobalSearch && (globalSearchQuery.isFetching || trimmedGlobal !== debouncedGlobalQuery)) ||
    (shouldUseServerBaseSearch &&
      (baseSearchQuery.isFetching || trimmedBaseQuery !== debouncedBaseQuery));

  return {
    knowledgeQuery,
    projects: projectsQuery.data ?? [],
    agents: agentsQuery.data ?? [],
    bases,
    providers,
    loadedModel,
    projectNames,
    grouped,
    baseById,
    trimmedGlobal,
    isGlobalSearch,
    isHome,
    isSimilarity,
    trimmedBaseQuery,
    activeBase,
    notesQuery,
    baseNotesLoadedCount: baseNotesLoaded.length,
    globalSearchSemantic: globalSearchQuery.data?.semantic,
    visibleEntries,
    selectedEntry,
    selectedNote,
    noteBase,
    totalNotes,
    totalStale,
    globalResultBaseCount,
    activeSearchError,
    isSearching,
  };
}
