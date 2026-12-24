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

/** `reembedding` is the base that the page is having re-embedded meanwhile, if any. */
export function useKnowledgeActions(source?: string, reembedding?: string) {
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
  function refuseUnderReembed(base: string) {
    if (base === reembedding) throw new Error(REEMBEDDING);
  }

  /** Reads again everything that shows the notes of `base`, besides its counts. */
  const refreshNotes = useCallback(
    (base: string) => {
      void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", base] });
      void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
      void cache.invalidateQueries({ queryKey: ["knowledge-similar-notes", source ?? ""] });
      void cache.invalidateQueries({ queryKey: ["knowledge-similar-pairs", source ?? ""] });
      void cache.invalidateQueries({ queryKey: ["knowledge-similarity-map", source ?? ""] });
      void cache.invalidateQueries({ queryKey: ["knowledge-authoring-similar", source ?? ""] });
    },
    [cache, source],
  );

  return {
    busy,
    // A refusal that is still on show is no longer true once the re-embed has ended.
    error: error === REEMBEDDING && !reembedding ? null : error,
    clearError: () => setError(null),
    refreshNotes,
    createBase: (input: NewKnowledgeBaseInput) =>
      run(async () => {
        const next = await createKnowledgeBase(source, input);
        cache.setQueryData(knowledgeKey(source), next);
        return next;
      }),
    removeBase: (base: string) =>
      run(async () => {
        const next = await removeKnowledgeBase(source, base);
        cache.setQueryData(knowledgeKey(source), next);
        refreshNotes(base);
        return next;
      }),
    addNote: (input: NewKnowledgeNoteInput) =>
      run(async () => {
        const saved = await addKnowledgeNote(source, input);
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        refreshNotes(input.base);
        return saved;
      }),
    editNote: (input: EditKnowledgeNoteInput) =>
      run(async () => {
        refuseUnderReembed(input.base);
        const saved = await editKnowledgeNote(source, input);
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        refreshNotes(input.base);
        return saved;
      }),
    removeNote: (base: string, id: string) =>
      run(async () => {
        refuseUnderReembed(base);
        const next = await removeKnowledgeNote(source, base, id);
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        refreshNotes(base);
        return next;
      }),
    reembed: (base: string) =>
      run(async () => {
        try {
          const report = await reembedKnowledgeBase(source, base);
          refreshNotes(base);
          return report;
        } finally {
          void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        }
      }),
  };
}
