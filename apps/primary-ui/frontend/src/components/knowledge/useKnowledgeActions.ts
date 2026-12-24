import { useEffect, useRef, useState } from "react";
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

export function useKnowledgeActions(source?: string) {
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

  function invalidateSimilarity() {
    void cache.invalidateQueries({ queryKey: ["knowledge-similar-notes", source ?? ""] });
    void cache.invalidateQueries({ queryKey: ["knowledge-similar-pairs", source ?? ""] });
    void cache.invalidateQueries({ queryKey: ["knowledge-similarity-map", source ?? ""] });
    void cache.invalidateQueries({ queryKey: ["knowledge-authoring-similar", source ?? ""] });
  }

  return {
    busy,
    error,
    clearError: () => setError(null),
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
        void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", base] });
        void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
        invalidateSimilarity();
        return next;
      }),
    addNote: (input: NewKnowledgeNoteInput) =>
      run(async () => {
        const saved = await addKnowledgeNote(source, input);
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", input.base] });
        void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
        invalidateSimilarity();
        return saved;
      }),
    editNote: (input: EditKnowledgeNoteInput) =>
      run(async () => {
        const saved = await editKnowledgeNote(source, input);
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", input.base] });
        void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
        invalidateSimilarity();
        return saved;
      }),
    removeNote: (base: string, id: string) =>
      run(async () => {
        const next = await removeKnowledgeNote(source, base, id);
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", base] });
        void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
        invalidateSimilarity();
        return next;
      }),
    reembed: (base: string) =>
      run(async () => {
        const report = await reembedKnowledgeBase(source, base);
        void cache.invalidateQueries({ queryKey: knowledgeKey(source) });
        void cache.invalidateQueries({ queryKey: ["knowledge-notes", source ?? "", base] });
        void cache.invalidateQueries({ queryKey: ["knowledge-search", source ?? ""] });
        invalidateSimilarity();
        return report;
      }),
  };
}
