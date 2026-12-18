import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  llmBackendsKey,
  type LlmBackendsState,
  type LlmSettings,
  type SaveLlmBackend,
  type TestResult,
} from "../../../lib/llm-backends";
import { secretsKey, type SecretsState } from "../../../lib/secrets";
import { settingsRequest } from "../../../lib/settings-api";

/**
 * Every backend mutation answers with the machine's fresh registry, replacing the cached query
 * immediately. Connection testing runs independently and never writes to disk.
 */
export function useLlmBackendActions(source?: string) {
  const cache = useQueryClient();
  const key = llmBackendsKey(source);
  const pending = useRef(false);
  const carried = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function write(
    label: string,
    path: string,
    body: unknown,
  ): Promise<LlmBackendsState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setFailed(null);
    setNotice(null);
    try {
      const state = await settingsRequest<LlmBackendsState>(source, path, body);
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
    save: async (body: SaveLlmBackend, inlineSecret?: { name: string; value: string }) => {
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
            description: `API key for ${body.label || body.id}`,
          });
          await cache.cancelQueries({ queryKey: secretsKey(source) });
          cache.setQueryData(secretsKey(source), freshSecrets);
        }
        const state = await settingsRequest<LlmBackendsState>(source, "/llm/backends/save", body);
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
    remove: (id: string) => write(`delete:${id}`, "/llm/backends/delete", { id }),
    releaseHold: (id: string) => write(`release:${id}`, "/llm/holds/release", { id }),
    saveSettings: (settings: LlmSettings) => write("settings", "/llm/settings", settings),
    test: async (draft: SaveLlmBackend) => {
      setTesting(true);
      setTestResult(null);
      setError(null);
      setFailed(null);
      try {
        const result = await settingsRequest<TestResult>(source, "/llm/backends/test", { draft });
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

export type LlmBackendActions = ReturnType<typeof useLlmBackendActions>;
