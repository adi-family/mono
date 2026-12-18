import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  embeddingBackendsKey,
  type EmbeddingBackendsState,
  type EmbeddingTestResult,
  type ReembedConsumerResult,
  type SaveEmbeddingBackend,
} from "../../../lib/embedding-backends";
import { secretsKey, type SecretsState } from "../../../lib/secrets";
import { settingsRequest } from "../../../lib/settings-api";

export function useEmbeddingBackendActions(source?: string) {
  const cache = useQueryClient();
  const key = embeddingBackendsKey(source);
  const pending = useRef(false);
  const carried = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [reembedding, setReembedding] = useState<Record<string, boolean>>({});
  const [reembedResults, setReembedResults] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<EmbeddingTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function write(
    label: string,
    path: string,
    body: unknown,
  ): Promise<EmbeddingBackendsState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setFailed(null);
    setNotice(null);
    try {
      const state = await settingsRequest<EmbeddingBackendsState>(source, path, body);
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData(key, state);
      return state;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
      setFailed(label);
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return {
    busy,
    reembedding,
    reembedResults,
    testing,
    testResult,
    error,
    notice,
    saveError: failed?.startsWith("save:") ? error : null,
    clearTest: () => setTestResult(null),
    announce: (message: string, carry = false) => {
      carried.current = carry;
      setNotice(message);
    },
    clear: () => {
      setError(null);
      setFailed(null);
      setNotice(null);
    },
    moved: () => {
      setTestResult(null);
      if (carried.current) {
        carried.current = false;
        return;
      }
      setError(null);
      setFailed(null);
      setNotice(null);
    },
    save: async (body: SaveEmbeddingBackend, inlineSecret?: { name: string; value: string }) => {
      if (pending.current) return null;
      pending.current = true;
      setBusy(`save:${body.id}`);
      setError(null);
      setFailed(null);
      setNotice(null);
      try {
        if (inlineSecret) {
          const freshSecrets = await settingsRequest<SecretsState>(source, "/secrets/set", {
            name: inlineSecret.name,
            project: null,
            value: inlineSecret.value,
            description: `API key for embedding backend ${body.label || body.id}`,
          });
          await cache.cancelQueries({ queryKey: secretsKey(source) });
          cache.setQueryData(secretsKey(source), freshSecrets);
        }
        const state = await settingsRequest<EmbeddingBackendsState>(
          source,
          "/embeddings/backends/save",
          body,
        );
        await cache.cancelQueries({ queryKey: key });
        cache.setQueryData(key, state);
        return state;
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
        setFailed(`save:${body.id}`);
        return null;
      } finally {
        pending.current = false;
        setBusy(null);
      }
    },
    remove: (id: string) => write(`delete:${id}`, "/embeddings/backends/delete", { id }),
    saveAssignments: (assignments: Record<string, string>) =>
      write("assignments", "/embeddings/settings", { assignments }),
    reembed: async (consumer: string) => {
      setReembedding((current) => ({ ...current, [consumer]: true }));
      setReembedResults((current) => {
        const next = { ...current };
        delete next[consumer];
        return next;
      });
      try {
        const result = await settingsRequest<ReembedConsumerResult>(source, "/embeddings/reembed", {
          consumer,
        });
        setReembedResults((current) => ({
          ...current,
          [consumer]: { ok: result.failed === 0, message: result.message },
        }));
        void cache.invalidateQueries({ queryKey: key });
      } catch (cause) {
        setReembedResults((current) => ({
          ...current,
          [consumer]: {
            ok: false,
            message: cause instanceof Error ? cause.message : "Re-embedding failed.",
          },
        }));
      } finally {
        setReembedding((current) => ({ ...current, [consumer]: false }));
      }
    },
    test: async (draft: SaveEmbeddingBackend) => {
      setTesting(true);
      setTestResult(null);
      setError(null);
      setFailed(null);
      try {
        const result = await settingsRequest<EmbeddingTestResult>(
          source,
          "/embeddings/backends/test",
          { draft },
        );
        setTestResult(result);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "The test request failed.");
        setFailed("test");
      } finally {
        setTesting(false);
      }
    },
  };
}

export type EmbeddingBackendActions = ReturnType<typeof useEmbeddingBackendActions>;
