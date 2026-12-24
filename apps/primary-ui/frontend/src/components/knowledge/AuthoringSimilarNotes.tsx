import { memo, useMemo } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight, LoaderCircle, Sparkles } from "lucide-react";

import { cn } from "@design-system/ui";

import {
  noteExcerpt,
  searchKnowledge,
  type KnowledgeBaseDto,
  type KnowledgeNoteDto,
} from "../../lib/knowledge";
import {
  buildAuthoringSimilarityQuery,
  DUPLICATE_SCORE_THRESHOLD,
  excludeSelfHit,
  knowledgeAuthoringSimilarKey,
  noteKey,
  similarityBadgeClass,
  similarityPercent,
  type SimilarityScope,
} from "../../lib/knowledge-similarity";
import { ScopeIcon } from "./ScopeIcon";
import { SimilarityScopeToggle } from "./SimilarityScopeToggle";
import { useDebouncedValue } from "./useKnowledgeActions";

export const AuthoringSimilarNotes = memo(function AuthoringSimilarNotes({
  source,
  baseId,
  editingNote,
  title,
  body,
  tags,
  scope,
  busy,
  baseById,
  labelForBase,
  onChangeScope,
  onOpenExistingNote,
}: {
  source?: string;
  baseId: string;
  editingNote?: KnowledgeNoteDto;
  title: string;
  body: string;
  tags: string;
  scope: SimilarityScope;
  /** The draft is being saved: leaving it now would lose the text and the error if that fails. */
  busy: boolean;
  baseById: ReadonlyMap<string, KnowledgeBaseDto>;
  labelForBase: (base: KnowledgeBaseDto | null | undefined, fallbackId?: string) => string;
  onChangeScope: (next: SimilarityScope) => void;
  onOpenExistingNote?: (baseId: string, noteId: string) => void;
}) {
  const rawQuery = useMemo(
    () => buildAuthoringSimilarityQuery(title, body, tags),
    [title, body, tags],
  );
  const debouncedQuery = useDebouncedValue(rawQuery, 450);
  const targetBases = useMemo(() => (scope === "base" ? [baseId] : []), [scope, baseId]);
  const ready = debouncedQuery.length >= 8;

  const query = useQuery({
    queryKey: knowledgeAuthoringSimilarKey(source, debouncedQuery, targetBases),
    queryFn: searchKnowledge(source, debouncedQuery, {
      text: false,
      bases: targetBases,
      limit: 6,
    }),
    enabled: ready,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    retry: false,
  });

  const matches = useMemo(
    () =>
      excludeSelfHit(query.data?.hits ?? [], editingNote?.base, editingNote?.id, 0.4).slice(0, 4),
    [query.data, editingNote?.base, editingNote?.id],
  );

  const hasDuplicateWarning = matches.some((h) => h.score >= DUPLICATE_SCORE_THRESHOLD);

  if (rawQuery.length < 8) {
    return null;
  }

  return (
    <div
      data-region="knowledge-authoring-similar"
      className={cn(
        "rounded-lg border px-3.5 py-3 text-xs",
        hasDuplicateWarning ? "border-amber-500/40 bg-amber-500/5" : "border-border bg-muted/25",
      )}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium">
          {hasDuplicateWarning ? (
            <AlertTriangle
              aria-hidden="true"
              className="size-3.5 text-amber-600 dark:text-amber-400"
            />
          ) : (
            <Sparkles aria-hidden="true" className="text-muted-foreground size-3.5" />
          )}
          <span>
            {hasDuplicateWarning ? "Potential duplicate notes" : "Similar existing notes"}
          </span>
          {(query.isFetching || rawQuery !== debouncedQuery) && (
            <LoaderCircle
              aria-hidden="true"
              className="text-muted-foreground size-3 motion-safe:animate-spin"
            />
          )}
        </div>
        <SimilarityScopeToggle scope={scope} onChange={onChangeScope} compact />
      </div>

      {query.isError ? (
        <p className="text-muted-foreground text-[11px]">
          Embedding preview unavailable right now — you can still save normally.
        </p>
      ) : matches.length === 0 ? (
        <p className="text-muted-foreground text-[11px]">
          {query.isFetching || rawQuery !== debouncedQuery
            ? "Checking for similar notes by meaning…"
            : "No close matches found so far."}
        </p>
      ) : (
        <div className="flex flex-col gap-1.5">
          {matches.map((hit) => {
            const hitBase = baseById.get(hit.base);
            const pct = similarityPercent(hit.score);
            const excerpt = noteExcerpt(hit.body, 96);
            return (
              <div
                key={noteKey(hit.base, hit.id)}
                data-slot="knowledge-authoring-similar-row"
                className="bg-background/80 border-border/70 flex items-start gap-2.5 rounded-md border px-2.5 py-2"
              >
                <span
                  className={cn(
                    "mt-0.5 shrink-0 rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums",
                    similarityBadgeClass(hit.score),
                  )}
                >
                  {pct}%
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate font-medium">{hit.title || hit.id}</span>
                    <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1 text-[10px]">
                      <ScopeIcon level={hitBase?.level ?? "global"} className="size-2.5 shrink-0" />
                      <span className="max-w-28 truncate">{labelForBase(hitBase, hit.base)}</span>
                    </span>
                  </div>
                  {excerpt && (
                    <p className="text-muted-foreground mt-0.5 line-clamp-1 text-[11px]">
                      {excerpt}
                    </p>
                  )}
                </div>
                {onOpenExistingNote && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onOpenExistingNote(hit.base, hit.id)}
                    className="text-muted-foreground hover:text-foreground inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50"
                    title={busy ? "Wait for the note to finish saving." : "Open existing note"}
                  >
                    Open
                    <ArrowUpRight aria-hidden="true" className="size-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
