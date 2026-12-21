import { memo, useCallback, useMemo, useState } from "react";
import {
  ArrowLeftRight,
  ArrowUpRight,
  Clock,
  LoaderCircle,
  Pencil,
  Search,
  Tag,
  Trash2,
  X,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { ChatMarkdown } from "../ChatMarkdown";
import {
  formatKnowledgeAge,
  noteExcerpt,
  type KnowledgeBaseDto,
  type KnowledgeNoteDto,
} from "../../lib/knowledge";
import {
  DUPLICATE_SCORE_THRESHOLD,
  filterSimilarPairs,
  pairKey,
  similarityBadgeClass,
  similarityPercent,
  type KnowledgeSimilarPairDto,
} from "../../lib/knowledge-similarity";
import { useStableList } from "../../lib/local-model-store";
import { ScopeIcon } from "./ScopeIcon";

const PairRow = memo(function PairRow({
  pair,
  isSelected,
  baseById,
  labelForBase,
  onSelect,
}: {
  pair: KnowledgeSimilarPairDto;
  isSelected: boolean;
  baseById: ReadonlyMap<string, KnowledgeBaseDto>;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onSelect: (key: string) => void;
}) {
  const key = pairKey(pair);
  const pct = similarityPercent(pair.score);
  const isNearDuplicate = pair.score >= DUPLICATE_SCORE_THRESHOLD;
  const baseA = baseById.get(pair.a.base);
  const baseB = baseById.get(pair.b.base);
  const sameBase = pair.a.base === pair.b.base;

  return (
    <button
      type="button"
      role="listitem"
      data-slot="knowledge-similar-pair-row"
      data-selected={isSelected ? "true" : undefined}
      onClick={() => onSelect(key)}
      className={cn(
        "border-border focus-visible:ring-ring flex w-full flex-col gap-2 border-b px-5 py-3.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset",
        isSelected ? "bg-muted/70" : "hover:bg-muted/40 bg-transparent",
      )}
    >
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums",
            similarityBadgeClass(pair.score),
          )}
        >
          {pct}%
        </span>
        {isNearDuplicate && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
            Near duplicate
          </span>
        )}
        <span className="text-muted-foreground ml-auto truncate text-[11px]">
          {sameBase ? labelForBase(baseA, pair.a.base) : "Cross-base"}
        </span>
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-start gap-2">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium">{pair.a.title || pair.a.id}</div>
          <div className="text-muted-foreground mt-0.5 flex items-center gap-1 text-[11px]">
            <ScopeIcon level={baseA?.level ?? "global"} className="size-3 shrink-0" />
            <span className="truncate">{labelForBase(baseA, pair.a.base)}</span>
          </div>
        </div>
        <ArrowLeftRight
          aria-hidden="true"
          className="text-muted-foreground/60 mt-1 size-3.5 shrink-0"
        />
        <div className="min-w-0">
          <div className="truncate text-[13px] font-medium">{pair.b.title || pair.b.id}</div>
          <div className="text-muted-foreground mt-0.5 flex items-center gap-1 text-[11px]">
            <ScopeIcon level={baseB?.level ?? "global"} className="size-3 shrink-0" />
            <span className="truncate">{labelForBase(baseB, pair.b.base)}</span>
          </div>
        </div>
      </div>

      <p className="text-muted-foreground line-clamp-1 text-xs">
        {noteExcerpt(pair.a.body, 80) || pair.a.id}
      </p>
    </button>
  );
});

const CompareNoteCard = memo(function CompareNoteCard({
  source,
  label,
  note,
  base,
  labelForBase,
  onOpenNote,
  onEditNote,
  onDeleteNote,
}: {
  source?: string;
  label: string;
  note: KnowledgeNoteDto;
  base: KnowledgeBaseDto | undefined;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onOpenNote: (baseId: string, noteId: string) => void;
  onEditNote: (note: KnowledgeNoteDto) => void;
  onDeleteNote: (note: KnowledgeNoteDto) => void;
}) {
  const age = formatKnowledgeAge(note.updated_at || note.created_at);
  return (
    <div className="border-border bg-card/40 flex min-h-0 flex-col rounded-xl border">
      <div className="border-border flex items-start justify-between gap-2 border-b px-4 py-3">
        <div className="min-w-0">
          <div className="text-muted-foreground flex items-center gap-1.5 text-[11px]">
            <span className="bg-muted rounded px-1.5 py-0.5 font-mono font-medium">{label}</span>
            <ScopeIcon level={base?.level ?? "global"} className="size-3 shrink-0" />
            <span className="truncate">{labelForBase(base, note.base)}</span>
          </div>
          <h3 className="mt-1.5 text-base leading-snug font-semibold">{note.title || note.id}</h3>
          <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
            <span className="font-mono">{note.id}</span>
            <span className="inline-flex items-center gap-1">
              <Clock aria-hidden="true" className="size-3" />
              {age === "now" ? "just now" : `${age} ago`}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            title="Open note"
            aria-label={`Open ${note.title || note.id}`}
            onClick={() => onOpenNote(note.base, note.id)}
            className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-7 items-center justify-center rounded-md transition-colors"
          >
            <ArrowUpRight aria-hidden="true" className="size-3.5" />
          </button>
          <button
            type="button"
            title="Edit note"
            aria-label={`Edit ${note.title || note.id}`}
            onClick={() => onEditNote(note)}
            className="text-muted-foreground hover:bg-muted/60 hover:text-foreground inline-flex size-7 items-center justify-center rounded-md transition-colors"
          >
            <Pencil aria-hidden="true" className="size-3.5" />
          </button>
          <button
            type="button"
            title="Delete note"
            aria-label={`Delete ${note.title || note.id}`}
            onClick={() => onDeleteNote(note)}
            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive inline-flex size-7 items-center justify-center rounded-md transition-colors"
          >
            <Trash2 aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      </div>

      {(note.tags ?? []).length > 0 && (
        <div className="border-border/60 flex flex-wrap items-center gap-1 border-b px-4 py-2">
          <Tag aria-hidden="true" className="text-muted-foreground mr-0.5 size-3" />
          {(note.tags ?? []).map((tag) => (
            <span
              key={tag}
              className="bg-muted text-muted-foreground rounded px-1.5 py-0.5 font-mono text-[11px]"
            >
              {tag}
            </span>
          ))}
        </div>
      )}

      <div className="text-foreground/90 min-h-0 flex-1 overflow-y-auto px-4 py-3 text-[13.5px] leading-relaxed">
        {note.body.trim() ? (
          <ChatMarkdown source={source}>{note.body}</ChatMarkdown>
        ) : (
          <p className="text-muted-foreground italic">This note has no body.</p>
        )}
      </div>
    </div>
  );
});

export const KnowledgeSimilarityPairsView = memo(function KnowledgeSimilarityPairsView({
  source,
  pairs,
  isPending,
  isFetching,
  error,
  minScore,
  scanned,
  totalEmbedded,
  baseById,
  labelForBase,
  onRetry,
  onLowerThreshold,
  onOpenNote,
  onEditNote,
  onDeleteNote,
}: {
  source?: string;
  pairs: readonly KnowledgeSimilarPairDto[];
  isPending: boolean;
  isFetching: boolean;
  error: unknown;
  minScore: number;
  scanned?: number;
  totalEmbedded?: number;
  baseById: ReadonlyMap<string, KnowledgeBaseDto>;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onRetry: () => void;
  onLowerThreshold: () => void;
  onOpenNote: (baseId: string, noteId: string) => void;
  onEditNote: (note: KnowledgeNoteDto) => void;
  onDeleteNote: (note: KnowledgeNoteDto) => void;
}) {
  const [filterQuery, setFilterQuery] = useState("");
  const [selectedPairKey, setSelectedPairKey] = useState<string | null>(null);

  const filtered = useMemo(() => filterSimilarPairs(pairs, filterQuery), [pairs, filterQuery]);
  const stablePairs = useStableList(
    filtered,
    useCallback((p: KnowledgeSimilarPairDto) => pairKey(p), []),
  );

  const selectedPair = useMemo(() => {
    if (stablePairs.length === 0) return null;
    if (selectedPairKey) {
      const found = stablePairs.find((p) => pairKey(p) === selectedPairKey);
      if (found) return found;
    }
    return stablePairs[0];
  }, [stablePairs, selectedPairKey]);

  const handleSelectPair = useCallback((key: string) => {
    setSelectedPairKey(key);
  }, []);

  if (error && pairs.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div role="alert" className="max-w-md rounded-xl border p-6 text-sm">
          <p className="font-medium">Couldn’t scan similar pairs.</p>
          <p className="text-muted-foreground mt-1 text-xs">
            {error instanceof Error ? error.message : "The similarity scan failed."}
          </p>
          <Button type="button" variant="outline" size="sm" className="mt-4" onClick={onRetry}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  const notEnoughEmbedded = totalEmbedded !== undefined && totalEmbedded < 2;

  return (
    <div
      data-region="knowledge-similarity-pairs"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {error ? (
        <div
          role="alert"
          className="border-destructive/30 bg-destructive/10 text-destructive flex shrink-0 items-center justify-between gap-3 border-b px-5 py-2 text-xs"
        >
          <span className="min-w-0 truncate">
            Showing cached pairs — refresh failed:{" "}
            {error instanceof Error ? error.message : "The similarity scan failed."}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 shrink-0 px-2 text-[11px]"
            onClick={onRetry}
          >
            Retry
          </Button>
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
        {/* Left list of pairs */}
        <section
          aria-label="Similar note pairs"
          className="border-border flex min-h-0 min-w-0 flex-col overflow-hidden border-b lg:w-[390px] lg:shrink-0 lg:border-r lg:border-b-0"
        >
          <div className="border-border flex shrink-0 items-center gap-2 border-b px-4 py-2.5">
            <label className="border-input bg-background focus-within:ring-ring/50 text-muted-foreground flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border px-2.5 focus-within:ring-2">
              <Search aria-hidden="true" className="size-3.5 shrink-0" />
              <input
                type="search"
                aria-label="Filter similar pairs"
                placeholder="Filter pairs by title, tag, or base…"
                value={filterQuery}
                onChange={(event) => setFilterQuery(event.target.value)}
                className="text-foreground placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent text-xs outline-none"
              />
              {filterQuery && (
                <button
                  type="button"
                  aria-label="Clear filter"
                  onClick={() => setFilterQuery("")}
                  className="text-muted-foreground hover:text-foreground inline-flex size-4 items-center justify-center"
                >
                  <X aria-hidden="true" className="size-3" />
                </button>
              )}
            </label>
            {isFetching && (
              <LoaderCircle
                aria-hidden="true"
                className="text-muted-foreground size-3.5 shrink-0 motion-safe:animate-spin"
              />
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {(isPending || (isFetching && totalEmbedded === undefined)) &&
            stablePairs.length === 0 ? (
              <div
                role="status"
                className="text-muted-foreground flex items-center gap-2 px-5 py-10 text-xs"
              >
                <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
                Scanning stored embeddings…
              </div>
            ) : stablePairs.length === 0 ? (
              <div className="flex flex-col items-start gap-2.5 px-5 py-10 text-xs">
                <p className="text-foreground font-medium">
                  {filterQuery
                    ? `No pairs match “${filterQuery}”.`
                    : notEnoughEmbedded
                      ? "Not enough embedded notes to compare"
                      : `No note pairs at or above ${Math.round(minScore * 100)}% similarity`}
                </p>
                <p className="text-muted-foreground leading-relaxed">
                  {notEnoughEmbedded
                    ? "Embed at least two notes to discover overlapping or duplicate knowledge."
                    : scanned !== undefined
                      ? `Scanned ${scanned} embedded notes. Lower the similarity threshold to broaden results.`
                      : "Lower the similarity threshold to broaden results."}
                </p>
                {!filterQuery && !notEnoughEmbedded && minScore > 0.35 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={onLowerThreshold}
                  >
                    Lower threshold to {Math.max(30, Math.round((minScore - 0.1) * 100))}%
                  </Button>
                )}
              </div>
            ) : (
              <div role="list" aria-label="Similar pairs">
                {stablePairs.map((pair) => {
                  const key = pairKey(pair);
                  return (
                    <PairRow
                      key={key}
                      pair={pair}
                      isSelected={selectedPair ? pairKey(selectedPair) === key : false}
                      baseById={baseById}
                      labelForBase={labelForBase}
                      onSelect={handleSelectPair}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </section>

        {/* Right side-by-side comparison pane */}
        <section
          aria-label="Pair comparison"
          className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto p-5 lg:p-6"
        >
          {selectedPair ? (
            <div className="flex min-h-0 flex-1 flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2.5">
                <span
                  className={cn(
                    "rounded-md border px-2 py-0.5 font-mono text-xs font-semibold tabular-nums",
                    similarityBadgeClass(selectedPair.score),
                  )}
                >
                  {similarityPercent(selectedPair.score)}% similar
                </span>
                {selectedPair.score >= DUPLICATE_SCORE_THRESHOLD && (
                  <span className="rounded-md bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                    Potential duplicate
                  </span>
                )}
                <span className="text-muted-foreground text-xs">
                  Best chunk match: #{selectedPair.chunk_a + 1} ↔ #{selectedPair.chunk_b + 1}
                </span>
              </div>

              <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 xl:grid-cols-2">
                <CompareNoteCard
                  source={source}
                  label="Note A"
                  note={selectedPair.a}
                  base={baseById.get(selectedPair.a.base)}
                  labelForBase={labelForBase}
                  onOpenNote={onOpenNote}
                  onEditNote={onEditNote}
                  onDeleteNote={onDeleteNote}
                />
                <CompareNoteCard
                  source={source}
                  label="Note B"
                  note={selectedPair.b}
                  base={baseById.get(selectedPair.b.base)}
                  labelForBase={labelForBase}
                  onOpenNote={onOpenNote}
                  onEditNote={onEditNote}
                  onDeleteNote={onDeleteNote}
                />
              </div>
            </div>
          ) : (
            <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-2 text-center text-sm">
              <ArrowLeftRight aria-hidden="true" className="size-6 opacity-40" />
              <p>Select a pair on the left to compare both notes side by side.</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
});
