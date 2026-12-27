import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  addKnowledgeNote,
  createKnowledgeBase,
  editKnowledgeNote,
  knowledgeKey,
  reembedKnowledgeBase,
  removeKnowledgeBase,
  removeKnowledgeNote,
  scopedBaseKey,
  type EditKnowledgeNoteInput,
  type NewKnowledgeBaseInput,
  type NewKnowledgeNoteInput,
} from "../../lib/knowledge";

export type SearchMode = "semantic" | "text";

export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

const REEMBEDDING = "This knowledge base is being re-embedded. Try again when that is done.";

/** `reembeddingKey` is `scopedBaseKey(node, base)` of the base being re-embedded meanwhile, if any. */
export function useKnowledgeActions(reembeddingKey?: string) {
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

  /**
   * Refuses to change a note under a re-embed of its base. `KnowledgeStore::reembed` does not check
   * that a note is still the one it read: it ends at one that is gone, so the notes after that are
   * not embedded, and gives one that was edited the vectors of its old text.
   */
  function refuseUnderReembed(source: string | undefined, base: string) {
    if (scopedBaseKey(source, base) === reembeddingKey) throw new Error(REEMBEDDING);
  }

  /** Reads again everything that shows the notes of `base` on `source`, besides its counts. */
  const refreshNotes = useCallback(
    (source: string | undefined, base: string) => {
      void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", base] });
      void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
      void cache.invalidateQueries({ queryKey: ["knowledge-similar-notes", source ?? ""] });
      void cache.invalidateQueries({ queryKey: ["knowledge-similar-pairs", source ?? ""] });
      void cache.invalidateQueries({ queryKey: ["knowledge-similarity-map", source ?? ""] });
      void cache.invalidateQueries({ queryKey: ["knowledge-authoring-similar", source ?? ""] });
    },
    [cache],
  );

  return {
    busy,
    // A refusal that is still on show is no longer true once the re-embed has ended.
    error: error === REEMBEDDING && !reembeddingKey ? null : error,
    clearError: () => setError(null),
    refreshNotes,
    createBase: (source: string | undefined, input: NewKnowledgeBaseInput) =>
      run(async () => {
        const next = await createKnowledgeBase(source, input);
        cache.setQueryData(knowledgeKey(source), next);
        return next;
      }),
    removeBase: (source: string | undefined, base: string) =>
      run(async () => {
        const next = await removeKnowledgeBase(source, base);
        cache.setQueryData(knowledgeKey(source), next);
        refreshNotes(source, base);
        return next;
      }),
    addNote: (source: string | undefined, input: NewKnowledgeNoteInput) =>
      run(async () => {
        const saved = await addKnowledgeNote(source, input);
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        refreshNotes(source, input.base);
        return saved;
      }),
    editNote: (source: string | undefined, input: EditKnowledgeNoteInput) =>
      run(async () => {
        refuseUnderReembed(source, input.base);
        const saved = await editKnowledgeNote(source, input);
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        refreshNotes(source, input.base);
        return saved;
      }),
    removeNote: (source: string | undefined, base: string, id: string) =>
      run(async () => {
        refuseUnderReembed(source, base);
        const next = await removeKnowledgeNote(source, base, id);
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        refreshNotes(source, base);
        return next;
      }),
    reembed: (source: string | undefined, base: string) =>
      run(async () => {
        try {
          const report = await reembedKnowledgeBase(source, base);
          refreshNotes(source, base);
          return report;
        } finally {
          void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        }
      }),
  };
}
