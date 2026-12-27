import { memo, useMemo } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowLeft, GitCompareArrows, Network } from "lucide-react";

import { cn } from "@design-system/ui";

import { sourceKey, sourceName } from "../../lib/app-chat-sources";
import { scopedBaseKey, type KnowledgeBaseDto, type KnowledgeNoteDto } from "../../lib/knowledge";
import {
  knowledgeSimilarityMapKey,
  knowledgeSimilarPairsKey,
  loadKnowledgeSimilarityMap,
  loadSimilarKnowledgePairs,
  MAX_SIMILARITY_THRESHOLD,
  MIN_SIMILARITY_THRESHOLD,
  readSavedSimilarityMap,
  similarPairsListStore,
  type SimilarityMapColorBy,
  type SimilarityScope,
  type SimilarityTab,
} from "../../lib/knowledge-similarity";
import { KnowledgeSimilarityMapView } from "./KnowledgeSimilarityMapView";
import { KnowledgeSimilarityPairsView } from "./KnowledgeSimilarityPairsView";
import { SimilarityScopeToggle } from "./SimilarityScopeToggle";
import { useDebouncedValue } from "./useKnowledgeActions";

const THRESHOLD_PRESETS = [
  { label: "Related", value: 0.55 },
  { label: "High", value: 0.7 },
  { label: "Duplicates", value: 0.85 },
] as const;

export const KnowledgeSimilarityView = memo(function KnowledgeSimilarityView({
  source,
  sourceList,
  mobileVisible = true,
  bases,
  baseByIdBySource,
  activeBase,
  scope,
  tab,
  threshold,
  colorBy,
  labelForBase,
  onBackToBases,
  onChangeSource,
  onChangeScope,
  onSelectScopedBase,
  onChangeTab,
  onChangeThreshold,
  onChangeColorBy,
  onOpenNote,
  onEditNote,
  onDeleteNote,
}: {
  source?: string;
  sourceList: readonly (string | undefined)[];
  mobileVisible?: boolean;
  bases: readonly KnowledgeBaseDto[];
  baseByIdBySource: ReadonlyMap<string, ReadonlyMap<string, KnowledgeBaseDto>>;
  activeBase: KnowledgeBaseDto | null;
  scope: SimilarityScope;
  tab: SimilarityTab;
  threshold: number;
  colorBy: SimilarityMapColorBy;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onBackToBases: () => void;
  onChangeSource: (next: string | undefined) => void;
  onChangeScope: (next: SimilarityScope) => void;
  onSelectScopedBase: (baseKey: string) => void;
  onChangeTab: (next: SimilarityTab) => void;
  onChangeThreshold: (next: number) => void;
  onChangeColorBy: (next: SimilarityMapColorBy) => void;
  onOpenNote: (source: string | undefined, baseId: string, noteId: string) => void;
  onEditNote: (note: KnowledgeNoteDto) => void;
  onDeleteNote: (note: KnowledgeNoteDto) => void;
}) {
  const debouncedThreshold = useDebouncedValue(threshold, 160);
  const multiSource = sourceList.length > 1;
  const scopedBase = activeBase ?? bases[0] ?? null;
  const scopedBaseId = scopedBase?.id ?? null;
  const scopedBaseKeyValue = scopedBase ? scopedBaseKey(scopedBase.node, scopedBase.id) : "";
  const effectiveSource = scope === "base" && scopedBase ? scopedBase.node : source;
  const baseById = useMemo(
    () => baseByIdBySource.get(sourceKey(effectiveSource)) ?? new Map<string, KnowledgeBaseDto>(),
    [baseByIdBySource, effectiveSource],
  );
  const targetBases = useMemo(
    () => (scope === "base" && scopedBaseId ? [scopedBaseId] : []),
    [scope, scopedBaseId],
  );

  const pairsViewId = `${effectiveSource ?? ""}|${targetBases.join(",")}|${debouncedThreshold.toFixed(2)}`;
  const savedPairs = useMemo(() => similarPairsListStore.read(pairsViewId), [pairsViewId]);

  const pairsQuery = useQuery({
    queryKey: knowledgeSimilarPairsKey(effectiveSource, targetBases, debouncedThreshold),
    queryFn: loadSimilarKnowledgePairs(effectiveSource, {
      bases: targetBases,
      minScore: debouncedThreshold,
      limit: 80,
    }),
    enabled: tab === "pairs",
    placeholderData: keepPreviousData,
    initialData: () =>
      savedPairs
        ? {
            model: null,
            bases: targetBases,
            min_score: debouncedThreshold,
            // Sentinel -1 indicates cached pair list does not carry scanned/total_embedded metadata yet.
            scanned: -1,
            total_embedded: -1,
            pairs: savedPairs.data,
          }
        : undefined,
    initialDataUpdatedAt: () => savedPairs?.savedAt,
    retry: false,
  });

  const mapViewId = `${effectiveSource ?? ""}|${targetBases.join(",")}|${debouncedThreshold.toFixed(2)}`;
  const savedMap = useMemo(() => readSavedSimilarityMap(mapViewId), [mapViewId]);

  const mapQuery = useQuery({
    queryKey: knowledgeSimilarityMapKey(effectiveSource, targetBases, debouncedThreshold),
    queryFn: loadKnowledgeSimilarityMap(effectiveSource, {
      bases: targetBases,
      minScore: debouncedThreshold,
      maxPoints: 300,
    }),
    enabled: tab === "map",
    placeholderData: keepPreviousData,
    initialData: () => savedMap?.data,
    initialDataUpdatedAt: () => savedMap?.savedAt,
    retry: false,
  });

  const tagNote = (note: KnowledgeNoteDto): KnowledgeNoteDto =>
    effectiveSource ? { ...note, node: effectiveSource } : note;

  const activeModel = tab === "pairs" ? pairsQuery.data?.model : mapQuery.data?.model;
  const pairsScanned =
    pairsQuery.data && pairsQuery.data.scanned >= 0 ? pairsQuery.data.scanned : undefined;
  const pairsTotalEmbedded =
    pairsQuery.data && pairsQuery.data.total_embedded >= 0
      ? pairsQuery.data.total_embedded
      : undefined;

  return (
    <section
      data-region="knowledge-similarity"
      aria-label="Knowledge similarity"
      className={cn(
        "min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
        mobileVisible ? "flex" : "hidden md:flex",
      )}
    >
      {/* Header + controls */}
      <header className="border-border flex shrink-0 flex-col gap-3 border-b px-5 py-4 lg:px-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              aria-label="Back to knowledge bases"
              onClick={onBackToBases}
              className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-7 items-center justify-center rounded-md md:hidden"
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
            </button>
            <Network
              aria-hidden="true"
              strokeWidth={1.8}
              className="text-muted-foreground size-5 shrink-0"
            />
            <div className="min-w-0">
              <h1 className="truncate text-base font-semibold">Embedding similarity</h1>
              <p className="text-muted-foreground truncate text-xs">
                {tab === "pairs"
                  ? `${pairsQuery.data?.pairs.length ?? 0} pairs ≥ ${Math.round(debouncedThreshold * 100)}%${
                      pairsScanned !== undefined ? ` · ${pairsScanned} embedded notes scanned` : ""
                    }`
                  : `${mapQuery.data?.points.length ?? 0} notes · ${mapQuery.data?.clusters ?? 0} clusters · ${mapQuery.data?.edges.length ?? 0} links`}
                {activeModel ? ` · ${activeModel}` : ""}
              </p>
            </div>
          </div>

          {/* Pairs vs 2D Map tab switch */}
          <div
            role="tablist"
            aria-label="Similarity views"
            data-slot="knowledge-similarity-tabs"
            className="bg-muted/60 inline-flex shrink-0 items-center rounded-lg border p-0.5 text-xs"
          >
            <button
              type="button"
              role="tab"
              aria-selected={tab === "pairs"}
              onClick={() => onChangeTab("pairs")}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 transition-colors",
                tab === "pairs"
                  ? "bg-background text-foreground font-medium shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <GitCompareArrows aria-hidden="true" className="size-3.5" />
              Pairs &amp; duplicates
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "map"}
              onClick={() => onChangeTab("map")}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 transition-colors",
                tab === "map"
                  ? "bg-background text-foreground font-medium shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <Network aria-hidden="true" className="size-3.5" />
              2D map &amp; clusters
            </button>
          </div>
        </div>

        {/* Scope & threshold controls */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
          <div className="flex items-center gap-2">
            <SimilarityScopeToggle
              scope={scope}
              onChange={onChangeScope}
              baseDisabled={!scopedBaseId}
              baseLabel={scopedBaseId ? "Single base" : "No bases"}
            />
            {scope === "all" && multiSource && (
              <select
                aria-label="Select machine for similarity"
                data-slot="knowledge-similarity-source"
                value={sourceKey(effectiveSource)}
                onChange={(event) => onChangeSource(event.target.value || undefined)}
                className="border-input bg-background text-foreground h-8 max-w-44 rounded-md border px-2 text-xs outline-none"
              >
                {sourceList.map((candidate) => (
                  <option key={sourceKey(candidate)} value={sourceKey(candidate)}>
                    {sourceName(candidate)}
                  </option>
                ))}
              </select>
            )}
            {scope === "base" && bases.length > 0 && (
              <select
                aria-label="Select knowledge base for similarity"
                value={scopedBaseKeyValue}
                onChange={(event) => onSelectScopedBase(event.target.value)}
                className="border-input bg-background text-foreground h-8 max-w-56 rounded-md border px-2 text-xs outline-none"
              >
                {bases.map((base) => {
                  const key = scopedBaseKey(base.node, base.id);
                  return (
                    <option key={key} value={key}>
                      {labelForBase(base)}
                      {multiSource ? ` · ${sourceName(base.node)}` : ""} ({base.embedded})
                    </option>
                  );
                })}
              </select>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <label className="flex items-center gap-2">
              <span className="text-muted-foreground">Min similarity</span>
              <input
                type="range"
                aria-label="Minimum cosine similarity threshold"
                min={MIN_SIMILARITY_THRESHOLD}
                max={MAX_SIMILARITY_THRESHOLD}
                step={0.05}
                value={threshold}
                onChange={(event) => onChangeThreshold(Number(event.target.value))}
                className="accent-foreground h-1.5 w-28 cursor-pointer"
              />
              <span className="w-9 font-mono font-medium tabular-nums">
                {Math.round(threshold * 100)}%
              </span>
            </label>
            <div className="flex items-center gap-1">
              {THRESHOLD_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => onChangeThreshold(preset.value)}
                  className={cn(
                    "rounded-md border px-2 py-0.5 text-[11px] transition-colors",
                    Math.abs(threshold - preset.value) < 0.01
                      ? "border-foreground/30 bg-muted text-foreground font-medium"
                      : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </header>

      {/* Active tab body */}
      {tab === "pairs" ? (
        <KnowledgeSimilarityPairsView
          source={effectiveSource}
          pairs={pairsQuery.data?.pairs ?? []}
          isPending={pairsQuery.isPending}
          isFetching={pairsQuery.isFetching}
          error={pairsQuery.error}
          minScore={debouncedThreshold}
          scanned={pairsScanned}
          totalEmbedded={pairsTotalEmbedded}
          baseById={baseById}
          labelForBase={labelForBase}
          onRetry={() => void pairsQuery.refetch()}
          onLowerThreshold={() =>
            onChangeThreshold(Math.max(MIN_SIMILARITY_THRESHOLD, +(threshold - 0.1).toFixed(2)))
          }
          onOpenNote={(baseId, noteId) => onOpenNote(effectiveSource, baseId, noteId)}
          onEditNote={(note) => onEditNote(tagNote(note))}
          onDeleteNote={(note) => onDeleteNote(tagNote(note))}
        />
      ) : (
        <KnowledgeSimilarityMapView
          points={mapQuery.data?.points ?? []}
          edges={mapQuery.data?.edges ?? []}
          clusters={mapQuery.data?.clusters ?? 0}
          totalEmbedded={mapQuery.data?.total_embedded ?? 0}
          minScore={debouncedThreshold}
          isPending={mapQuery.isPending}
          isFetching={mapQuery.isFetching}
          error={mapQuery.error}
          colorBy={colorBy}
          baseById={baseById}
          labelForBase={labelForBase}
          onRetry={() => void mapQuery.refetch()}
          onChangeColorBy={onChangeColorBy}
          onOpenNote={(baseId, noteId) => onOpenNote(effectiveSource, baseId, noteId)}
          onEditNote={(note) => onEditNote(tagNote(note))}
        />
      )}
    </section>
  );
});
