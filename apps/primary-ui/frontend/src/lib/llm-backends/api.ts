import { settingsRequest } from "../settings-api";
import { fallbackFormSpec } from "./presets";
import type { AgentFormSpec, BackendModelsResponse, LlmBackendsState } from "./types";

// ---- Queries -------------------------------------------------------------------------------

export const llmBackendsKey = (source?: string) => ["settings-llm-backends", source ?? ""] as const;
export const llmFormSpecKey = (source?: string) =>
  ["settings-llm-form-spec", source ?? ""] as const;
export const llmBackendModelsKey = (
  source: string | undefined,
  runtime: string,
  software: string,
  settings: string,
  apiKeyEnv = "",
) => ["settings-llm-backend-models", source ?? "", runtime, software, settings, apiKeyEnv] as const;

export const loadLlmBackends =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<LlmBackendsState>(source, "/llm/backends", undefined, signal);

export const loadLlmBackendModels =
  (
    source: string | undefined,
    params: {
      runtime: string;
      software: string;
      settings: string;
      apiKeyEnv?: string;
      refresh?: boolean;
    },
  ) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<BackendModelsResponse>(
      source,
      "/llm/backends/models",
      {
        runtime: params.runtime,
        software: params.software,
        settings: params.settings,
        api_key_env: params.apiKeyEnv ?? "",
        refresh: !!params.refresh,
      },
      signal,
    );

export const loadLlmFormSpec =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<AgentFormSpec> => {
    const response = await settingsRequest<{ form?: AgentFormSpec }>(
      source,
      "/agents",
      undefined,
      signal,
    );
    return response.form ?? fallbackFormSpec;
  };
