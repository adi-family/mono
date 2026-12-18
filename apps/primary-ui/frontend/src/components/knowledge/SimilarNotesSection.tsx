import { memo, useCallback, useMemo } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowUpRight, LoaderCircle, Network, RefreshCw, Sparkles } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import {
  noteExcerpt,
  type KnowledgeBaseDto,
  type KnowledgeHitDto,
  type KnowledgeNoteDto,
} from "../../lib/knowledge";
import {
  DUPLICATE_SCORE_THRESHOLD,
  knowledgeSimilarNotesKey,
  loadSimilarKnowledgeNotes,
  noteKey,
  similarityBadgeClass,
  similarityPercent,
  similarNotesListStore,
  type SimilarityScope,
} from "../../lib/knowledge-similarity";
import { useStableList } from "../../lib/local-model-store";
import { ScopeIcon } from "./ScopeIcon";
import { SimilarityScopeToggle } from "./SimilarityScopeToggle";

const SimilarNoteRow = memo(function SimilarNoteRow({
  hit,
  hitBase,
  baseLabel,
  onSelect,
}: {
  hit: KnowledgeHitDto;
  hitBase: KnowledgeBaseDto | undefined;
  baseLabel: string;
  onSelect: (baseId: string, noteId: string) => void;
}) {
  const excerpt = noteExcerpt(hit.body, 130);
  const pct = similarityPercent(hit.score);
  const isNearDuplicate = hit.score >= DUPLICATE_SCORE_THRESHOLD;

  return (
    <button
      type="button"
      data-slot="knowledge-similar-note-row"
      data-note-id={hit.id}
      onClick={() => onSelect(hit.base, hit.id)}
      className="border-border hover:bg-muted/40 focus-visible:ring-ring group flex w-full items-start gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors outline-none focus-visible:ring-2"
    >
      <span
        className={cn(
          "mt-0.5 shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums",
          similarityBadgeClass(hit.score),
        )}
        title={`Cosine similarity ${(hit.score * 100).toFixed(1)}%`}
      >
        {pct}%
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-[13px] font-medium">{hit.title || hit.id}</span>
          {isNearDuplicate && (
            <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
              Near duplicate
            </span>
          )}
        </span>
        {excerpt && (
          <span className="text-muted-foreground line-clamp-1 text-xs leading-snug">{excerpt}</span>
        )}
        <span className="text-muted-foreground flex items-center gap-2 text-[11px]">
          <span className="inline-flex min-w-0 items-center gap-1">
            <ScopeIcon level={hitBase?.level ?? "global"} className="size-3 shrink-0" />
            <span className="truncate">{baseLabel}</span>
          </span>
          {(hit.tags ?? []).slice(0, 3).map((tag) => (
            <span key={tag} className="bg-muted/80 rounded px-1 py-0.5 font-mono text-[10px]">
              {tag}
            </span>
          ))}
        </span>
      </span>
      <ArrowUpRight
        aria-hidden="true"
        className="text-muted-foreground/60 group-hover:text-foreground mt-1 size-3.5 shrink-0 transition-colors"
      />
    </button>
  );
});

export const SimilarNotesSection = memo(function SimilarNotesSection({
  source,
  note,
  noteBase,
  baseById,
  scope,
  busy,
  labelForBase,
  onChangeScope,
  onOpenNote,
  onOpenSimilarity,
  onReembed,
}: {
  source?: string;
  note: KnowledgeNoteDto;
  noteBase: KnowledgeBaseDto | null;
  baseById: ReadonlyMap<string, KnowledgeBaseDto>;
  scope: SimilarityScope;
  busy: boolean;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onChangeScope: (next: SimilarityScope) => void;
  onOpenNote: (baseId: string, noteId: string) => void;
  onOpenSimilarity: () => void;
  onReembed?: (base: KnowledgeBaseDto) => void;
}) {
  const targetBases = useMemo(
    () => (scope === "base" && note.base ? [note.base] : []),
    [scope, note.base],
  );
  const viewId = `${source ?? ""}|${note.base}|${note.id}|${targetBases.join(",")}`;
  const saved = useMemo(() => similarNotesListStore.read(viewId), [viewId]);

  const query = useQuery({
    queryKey: knowledgeSimilarNotesKey(source, note.base, note.id, targetBases),
    queryFn: loadSimilarKnowledgeNotes(source, {
      base: note.base,
      id: note.id,
      bases: targetBases,
      limit: 8,
      minScore: 0.25,
    }),
    enabled: Boolean(note.embedded && note.base && note.id),
    placeholderData: keepPreviousData,
    initialData: () =>
      saved
        ? {
            base: note.base,
            id: note.id,
            model: note.model ?? null,
            bases: targetBases,
            hits: saved.data,
          }
        : undefined,
    initialDataUpdatedAt: () => saved?.savedAt,
    retry: false,
  });

  const hits = useStableList(
    query.data?.hits ?? [],
    useCallback((h: KnowledgeHitDto) => noteKey(h.base, h.id), []),
  );

  return (
    <section
      data-region="knowledge-similar-notes"
      aria-label="Similar notes"
      className="flex max-w-[680px] flex-col gap-3 pt-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
          <h3 className="text-sm font-medium">Similar notes</h3>
          {note.embedded && !query.isPending && (
            <span className="text-muted-foreground font-mono text-xs">{hits.length}</span>
          )}
          {query.isFetching && (
            <LoaderCircle
              aria-hidden="true"
              className="text-muted-foreground size-3.5 motion-safe:animate-spin"
            />
          )}
        </div>
        <div className="flex items-center gap-2">
          <SimilarityScopeToggle scope={scope} onChange={onChangeScope} compact />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 px-2 text-xs"
            onClick={onOpenSimilarity}
          >
            <Network aria-hidden="true" className="size-3.5" />
            Explore
          </Button>
        </div>
      </div>

      {!note.embedded ? (
        <div className="border-border bg-muted/25 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3.5 py-3 text-xs">
          <span className="text-muted-foreground">
            This note is not embedded yet, so embedding similarity is unavailable.
          </span>
          {noteBase && onReembed && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              disabledReason="Wait for the current action to finish."
              className="h-7 gap-1.5 px-2.5 text-xs"
              onClick={() => onReembed(noteBase)}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-3", busy && "motion-safe:animate-spin")}
              />
              Embed base
            </Button>
          )}
        </div>
      ) : query.isError ? (
        <p role="alert" className="text-muted-foreground text-xs">
          Couldn’t compute similar notes:{" "}
          {query.error instanceof Error ? query.error.message : "request failed"}.
        </p>
      ) : query.isPending && hits.length === 0 ? (
        <div className="text-muted-foreground flex items-center gap-2 py-2 text-xs">
          <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
          Comparing stored embeddings…
        </div>
      ) : hits.length === 0 ? (
        <p className="text-muted-foreground text-xs">
          No similar embedded notes found{" "}
          {scope === "base" ? "in this knowledge base" : "across visible knowledge bases"}.
        </p>
      ) : (
        <div className="flex flex-col gap-2">
          {hits.map((hit) => {
            const hitBase = baseById.get(hit.base);
            return (
              <SimilarNoteRow
                key={noteKey(hit.base, hit.id)}
                hit={hit}
                hitBase={hitBase}
                baseLabel={labelForBase(hitBase, hit.base)}
                onSelect={onOpenNote}
              />
            );
          })}
        </div>
      )}
    </section>
  );
});
