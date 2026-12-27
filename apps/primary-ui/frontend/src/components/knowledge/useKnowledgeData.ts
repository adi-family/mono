import { useMemo } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";

import { KnowledgeDocument } from "../../graphql/generated/graphql";
import { sourceKey, sourceName } from "../../lib/app-chat-sources";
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
  scopedBaseKey,
  scopedNoteKey,
  searchKnowledge,
  type KnowledgeAgentOption,
  type KnowledgeBaseDto,
  type KnowledgeHitDto,
  type KnowledgeProviderDto,
} from "../../lib/knowledge";
import { useLiveGraphqlMany } from "../../lib/live-ws";
import type { SettingsProject } from "../../lib/settings-api";
import type { VisibleKnowledgeEntry } from "./KnowledgeNotesPane";
import { useDebouncedValue, type SearchMode } from "./useKnowledgeActions";

export function useKnowledgeData(params: {
  sourceList: readonly (string | undefined)[];
  preferredSource?: string;
  view: "home" | "base" | "similarity";
  selectedBaseKey: string | null;
  selectedNoteKey: string | null;
  globalQuery: string;
  baseQuery: string;
  searchMode: SearchMode;
  notesLimit: number;
}) {
  const {
    sourceList,
    preferredSource,
    view,
    selectedBaseKey,
    selectedNoteKey,
    globalQuery,
    baseQuery,
    searchMode,
    notesLimit,
  } = params;

  const liveKnowledge = useLiveGraphqlMany(
    KnowledgeDocument,
    sourceList.map((source) => ({
      source,
      queryKey: knowledgeKey(source),
      transform: mapKnowledgeState,
    })),
  );

  const knowledgeQueries = useQueries({
    queries: sourceList.map((source, position) => ({
      queryKey: knowledgeKey(source),
      queryFn: loadKnowledge(source),
      refetchInterval: liveKnowledge[position] ? false : source ? 30000 : 15000,
      retry: false,
    })),
  });

  const projectQueries = useQueries({
    queries: sourceList.map((source) => ({
      queryKey: knowledgeProjectsKey(source),
      queryFn: loadKnowledgeProjects(source),
      staleTime: 60000,
      retry: false,
    })),
  });

  const agentQueries = useQueries({
    queries: sourceList.map((source) => ({
      queryKey: knowledgeAgentsKey(source),
      queryFn: loadKnowledgeAgents(source),
      staleTime: 60000,
      retry: false,
    })),
  });

  const {
    bases,
    baseByKey,
    basesBySource,
    baseByIdBySource,
    providersBySource,
    loadedModels,
    projectsBySource,
    agentsBySource,
    projectNamesBySource,
    mergedProjectNames,
  } = useMemo(() => {
    const allBases: KnowledgeBaseDto[] = [];
    const byKey = new Map<string, KnowledgeBaseDto>();
    const bySource = new Map<string, KnowledgeBaseDto[]>();
    const idMapBySource = new Map<string, Map<string, KnowledgeBaseDto>>();
    const provBySource = new Map<string, KnowledgeProviderDto[]>();
    const models = new Set<string>();
    const projBySource = new Map<string, SettingsProject[]>();
    const agBySource = new Map<string, KnowledgeAgentOption[]>();
    const projNamesBySource = new Map<string, Map<string, string>>();
    const mergedNames = new Map<string, string>();

    sourceList.forEach((source, position) => {
      const sKey = sourceKey(source);
      const kData = knowledgeQueries[position]?.data;
      const pData = projectQueries[position]?.data ?? [];
      const aData = agentQueries[position]?.data ?? [];

      projBySource.set(sKey, pData);
      agBySource.set(sKey, aData);
      const pNames = buildProjectNameMap(pData);
      projNamesBySource.set(sKey, pNames);
      for (const [id, name] of pNames) {
        if (!mergedNames.has(id)) mergedNames.set(id, name);
      }

      const sourceBases: KnowledgeBaseDto[] = (kData?.bases ?? []).map((b) =>
        source ? { ...b, node: source } : b,
      );
      bySource.set(sKey, sourceBases);
      const idMap = new Map<string, KnowledgeBaseDto>();
      for (const b of sourceBases) {
        allBases.push(b);
        byKey.set(scopedBaseKey(b.node, b.id), b);
        idMap.set(b.id, b);
      }
      idMapBySource.set(sKey, idMap);
      provBySource.set(sKey, kData?.providers ?? []);
      if (kData?.model) models.add(kData.model);
    });

    return {
      bases: allBases,
      baseByKey: byKey,
      basesBySource: bySource,
      baseByIdBySource: idMapBySource,
      providersBySource: provBySource,
      loadedModels: [...models],
      projectsBySource: projBySource,
      agentsBySource: agBySource,
      projectNamesBySource: projNamesBySource,
      mergedProjectNames: mergedNames,
    };
  }, [sourceList, knowledgeQueries, projectQueries, agentQueries]);

  const anyData = knowledgeQueries.some((q) => q.data !== undefined);
  const allPending = !anyData && knowledgeQueries.every((q) => q.isPending);
  const allErrored = !anyData && knowledgeQueries.every((q) => q.isError);
  const sourceFailures = useMemo(
    () =>
      knowledgeQueries.flatMap((q, position) => {
        if (!q.isError || q.data !== undefined) return [];
        const source = sourceList[position];
        return [
          {
            machine: source ? sourceName(source) : "this machine",
            message: q.error instanceof Error ? q.error.message : "The request failed.",
          },
        ];
      }),
    [knowledgeQueries, sourceList],
  );

  const grouped = useMemo(
    () => groupKnowledgeBases(bases, mergedProjectNames),
    [bases, mergedProjectNames],
  );

  const trimmedGlobal = globalQuery.trim();
  const isGlobalSearch = trimmedGlobal.length > 0;
  const isSimilarity = view === "similarity" && !isGlobalSearch;
  const isHome = view === "home" && !isGlobalSearch;

  const debouncedGlobalQuery = useDebouncedValue(trimmedGlobal, searchMode === "text" ? 180 : 350);
  const trimmedBaseQuery = baseQuery.trim();
  const debouncedBaseQuery = useDebouncedValue(trimmedBaseQuery, searchMode === "text" ? 180 : 350);

  const activeBase = useMemo(() => {
    if (selectedBaseKey && baseByKey.has(selectedBaseKey)) {
      return baseByKey.get(selectedBaseKey)!;
    }
    return bases[0] ?? null;
  }, [selectedBaseKey, baseByKey, bases]);

  const activeSource = activeBase?.node;

  const notesQuery = useQuery({
    queryKey: knowledgeNotesKey(activeSource, activeBase?.id ?? "", notesLimit),
    queryFn: loadKnowledgeNotes(activeSource, activeBase?.id ?? "", notesLimit),
    enabled: !isHome && !isSimilarity && !isGlobalSearch && Boolean(activeBase?.id),
    retry: false,
  });

  const globalSearchQueries = useQueries({
    queries: sourceList.map((source) => ({
      queryKey: knowledgeSearchKey(source, debouncedGlobalQuery, searchMode === "text", []),
      queryFn: searchKnowledge(source, debouncedGlobalQuery, {
        text: searchMode === "text",
        bases: [],
        limit: 50,
      }),
      enabled: debouncedGlobalQuery.length > 0,
      retry: false,
    })),
  });

  const baseNotesLoaded = useMemo(
    () =>
      (notesQuery.data?.notes ?? []).map((note) =>
        activeSource ? { ...note, node: activeSource } : note,
      ),
    [notesQuery.data?.notes, activeSource],
  );

  const shouldUseServerBaseSearch =
    !isGlobalSearch &&
    !isHome &&
    !isSimilarity &&
    Boolean(activeBase?.id) &&
    debouncedBaseQuery.length > 0 &&
    (searchMode === "semantic" || (activeBase?.notes ?? 0) > baseNotesLoaded.length);

  const baseSearchQuery = useQuery({
    queryKey: knowledgeSearchKey(
      activeSource,
      debouncedBaseQuery,
      searchMode === "text",
      activeBase ? [activeBase.id] : [],
    ),
    queryFn: searchKnowledge(activeSource, debouncedBaseQuery, {
      text: searchMode === "text",
      bases: activeBase ? [activeBase.id] : [],
      limit: 50,
    }),
    enabled: shouldUseServerBaseSearch,
    retry: false,
  });

  const globalSearchHits = useMemo(() => {
    const merged: KnowledgeHitDto[] = [];
    globalSearchQueries.forEach((query, position) => {
      const source = sourceList[position];
      for (const hit of query.data?.hits ?? []) {
        merged.push(source ? { ...hit, node: source } : hit);
      }
    });
    merged.sort(
      (a, b) =>
        b.score - a.score ||
        (b.updated_at || b.created_at) - (a.updated_at || a.created_at) ||
        a.id.localeCompare(b.id),
    );
    return merged;
  }, [globalSearchQueries, sourceList]);

  const visibleEntries: VisibleKnowledgeEntry[] = useMemo(() => {
    if (isGlobalSearch) {
      return globalSearchHits.map((hit) => ({
        key: scopedNoteKey(hit.node, hit.base, hit.id),
        note: hit,
        score: hit.score,
      }));
    }
    if (shouldUseServerBaseSearch) {
      return (baseSearchQuery.data?.hits ?? []).map((hit: KnowledgeHitDto) => {
        const tagged = activeSource ? { ...hit, node: activeSource } : hit;
        return {
          key: scopedNoteKey(tagged.node, tagged.base, tagged.id),
          note: tagged,
          score: tagged.score,
        };
      });
    }
    const filtered = trimmedBaseQuery
      ? filterNotesLocally(baseNotesLoaded, trimmedBaseQuery)
      : baseNotesLoaded;
    return filtered.map((note) => ({
      key: scopedNoteKey(note.node, note.base || activeBase?.id || "", note.id),
      note,
    }));
  }, [
    isGlobalSearch,
    globalSearchHits,
    shouldUseServerBaseSearch,
    baseSearchQuery.data,
    activeSource,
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
    if (preferredSource) {
      const fromPreferred = visibleEntries.find((entry) => entry.note.node === preferredSource);
      if (fromPreferred) return fromPreferred;
    }
    return visibleEntries[0];
  }, [visibleEntries, selectedNoteKey, preferredSource]);

  const selectedNote = selectedEntry?.note ?? null;
  const noteSource = selectedNote ? selectedNote.node : activeBase?.node;
  const noteBase = selectedNote
    ? (baseByKey.get(scopedBaseKey(selectedNote.node, selectedNote.base)) ?? activeBase)
    : activeBase;

  const totalNotes = useMemo(() => bases.reduce((sum, b) => sum + b.notes, 0), [bases]);
  const totalStale = useMemo(() => bases.reduce((sum, b) => sum + b.stale, 0), [bases]);
  const globalResultBaseCount = useMemo(
    () => new Set(globalSearchHits.map((h) => scopedBaseKey(h.node, h.base))).size,
    [globalSearchHits],
  );

  const allGlobalSearchesErrored =
    globalSearchQueries.length > 0 && globalSearchQueries.every((q) => q.isError);
  const globalSearchSemantic = useMemo(() => {
    const answered = globalSearchQueries.filter((q) => q.data !== undefined);
    if (answered.length === 0) return undefined;
    return answered.some((q) => q.data?.semantic);
  }, [globalSearchQueries]);

  const activeSearchError = isGlobalSearch
    ? allGlobalSearchesErrored
      ? (globalSearchQueries[0]?.error ?? null)
      : null
    : shouldUseServerBaseSearch
      ? baseSearchQuery.error
      : null;

  const isSearching =
    (isGlobalSearch &&
      (globalSearchQueries.some((q) => q.isFetching) || trimmedGlobal !== debouncedGlobalQuery)) ||
    (shouldUseServerBaseSearch &&
      (baseSearchQuery.isFetching || trimmedBaseQuery !== debouncedBaseQuery));

  const retryFailedKnowledge = () => {
    for (const q of knowledgeQueries) {
      if (q.isError) void q.refetch();
    }
  };

  return {
    anyData,
    allPending,
    allErrored,
    firstError: knowledgeQueries[0]?.error ?? null,
    sourceFailures,
    retryFailedKnowledge,
    bases,
    basesBySource,
    baseByKey,
    baseByIdBySource,
    providersBySource,
    loadedModel: loadedModels.length === 1 ? loadedModels[0] : loadedModels.join(", ") || null,
    projectsBySource,
    agentsBySource,
    projectNamesBySource,
    grouped,
    trimmedGlobal,
    isGlobalSearch,
    isHome,
    isSimilarity,
    trimmedBaseQuery,
    activeBase,
    activeSource,
    notesQuery,
    baseNotesLoadedCount: baseNotesLoaded.length,
    globalSearchSemantic,
    visibleEntries,
    selectedEntry,
    selectedNote,
    noteSource,
    noteBase,
    totalNotes,
    totalStale,
    globalResultBaseCount,
    activeSearchError,
    isSearching,
  };
}
