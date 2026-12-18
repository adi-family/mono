import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, RefreshCw, SlidersHorizontal, X } from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Button, Field, Input, Select } from "@design-system/ui";

import {
  fieldApplies,
  type AgentBackendRow,
  type AgentFormSpec,
  type LlmBackend,
} from "../../../lib/agents";
import {
  CUSTOM_MODEL_SENTINEL,
  cliModelSelectOptions,
  formatTokens,
  isGroupBackend,
  llmBackendHref,
  llmBackendModelsKey,
  loadLlmBackendModels,
  modelSuggestionsFor,
  softwareCategoryForRuntime,
} from "../../../lib/llm-backends";
import { SchemaFieldControl } from "./SchemaFieldControl";

export function BackendChainRow({
  source,
  row,
  index,
  total,
  known,
  spec,
  onMove,
  onRemove,
  onUpdateOverrides,
}: {
  source?: string;
  row: AgentBackendRow;
  index: number;
  total: number;
  known?: LlmBackend;
  spec?: AgentFormSpec | null;
  onMove: (to: number) => void;
  onRemove: () => void;
  onUpdateOverrides: (overrides: Record<string, unknown>) => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [forceCustomModel, setForceCustomModel] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const overrides = row.overrides ?? {};
  const dialOverrideCount = Object.keys(overrides).filter(
    (k) =>
      k !== "model" && overrides[k] !== "" && overrides[k] !== null && overrides[k] !== undefined,
  ).length;

  const isSingleKnown = Boolean(known && !isGroupBackend(known));
  const knownRuntime = isSingleKnown ? (known?.runtime ?? "").trim() : "";
  const knownProvider = isSingleKnown ? (known?.provider ?? "").trim() : "";
  const knownSoftware = isSingleKnown ? (known?.software ?? "").trim() : "";
  const knownSettings = isSingleKnown ? (known?.settings ?? "").trim() : "";
  const knownApiKeyEnv = isSingleKnown ? (known?.api_key_env ?? "").trim() : "";
  const softwareCategory = knownRuntime ? softwareCategoryForRuntime(knownRuntime) : null;

  const modelsQueryKey = llmBackendModelsKey(
    source,
    knownRuntime,
    knownSoftware,
    knownSettings,
    knownApiKeyEnv,
  );
  const modelsQuery = useQuery({
    queryKey: modelsQueryKey,
    queryFn: loadLlmBackendModels(source, {
      runtime: knownRuntime,
      software: knownSoftware,
      settings: knownSettings,
      apiKeyEnv: knownApiKeyEnv,
    }),
    enabled: !!softwareCategory,
    staleTime: 60_000,
    retry: false,
  });

  const dialFields = useMemo(() => {
    if (!spec || !isSingleKnown) return [];
    return spec.fields.filter(
      (f) => f.owner === "dial" && fieldApplies(f, knownRuntime, knownProvider),
    );
  }, [spec, isSingleKnown, knownRuntime, knownProvider]);

  const overrideModel = typeof overrides.model === "string" ? overrides.model : "";
  const effectiveModel = overrideModel || known?.model || "";
  const modelSuggestions = useMemo(
    () => (spec && knownRuntime ? modelSuggestionsFor(spec, knownRuntime, knownProvider) : []),
    [spec, knownRuntime, knownProvider],
  );
  const modelChoices = useMemo(() => {
    if (!isSingleKnown || (!softwareCategory && modelSuggestions.length === 0)) return null;
    const base = cliModelSelectOptions(
      softwareCategory ? modelsQuery.data?.models : undefined,
      modelSuggestions,
      overrideModel,
    );
    const defaultLabel = known?.model ? `Backend default (${known.model})` : "Backend default";
    return {
      ...base,
      options: [{ value: "", label: defaultLabel }, ...base.options],
    };
  }, [
    isSingleKnown,
    softwareCategory,
    modelsQuery.data?.models,
    modelSuggestions,
    overrideModel,
    known?.model,
  ]);
  const showCustomModelInput = Boolean(modelChoices && (forceCustomModel || modelChoices.isCustom));
  const modelSelectValue = showCustomModelInput ? CUSTOM_MODEL_SENTINEL : overrideModel.trim();
  const loadingModels = modelsQuery.isFetching || refreshingModels;

  async function refreshLiveModels() {
    if (!softwareCategory || refreshingModels) return;
    setRefreshingModels(true);
    try {
      const controller = new AbortController();
      const fresh = await loadLlmBackendModels(source, {
        runtime: knownRuntime,
        software: knownSoftware,
        settings: knownSettings,
        apiKeyEnv: knownApiKeyEnv,
        refresh: true,
      })({ signal: controller.signal });
      queryClient.setQueryData(modelsQueryKey, fresh);
    } catch {
      // Non-fatal: keep existing options.
    } finally {
      setRefreshingModels(false);
    }
  }

  const setOverride = (key: string, value: string, numeric = false) => {
    const next = { ...overrides };
    const trimmed = value.trim();
    if (!trimmed) {
      delete next[key];
    } else if (numeric) {
      const parsed = Number(trimmed);
      next[key] = Number.isFinite(parsed) ? parsed : trimmed;
    } else {
      next[key] = trimmed;
    }
    onUpdateOverrides(next);
  };

  return (
    <li data-slot="agent-backend-row" className="rounded-lg border">
      <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
        <span className="text-muted-foreground w-5 text-center font-mono text-xs tabular-nums">
          {index + 1}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {known ? (
              <Link
                to={llmBackendHref(row.backend)}
                className="focus-visible:ring-ring rounded-sm font-mono text-sm font-medium underline-offset-4 outline-none hover:underline focus-visible:ring-2"
              >
                {row.backend}
              </Link>
            ) : (
              <span className="font-mono text-sm font-medium">{row.backend}</span>
            )}
            {!known ? (
              <Badge variant="warning">Not found</Badge>
            ) : isGroupBackend(known) ? (
              <Badge variant="muted">
                Group · {(known.members ?? []).length}{" "}
                {(known.members ?? []).length === 1 ? "member" : "members"}
              </Badge>
            ) : (
              <span className="text-muted-foreground text-xs">
                {[
                  known.runtime,
                  effectiveModel,
                  known.context_tokens ? `${formatTokens(known.context_tokens)} ctx` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
            {overrideModel.trim() && (
              <Badge variant="secondary" data-slot="agent-backend-model-override-badge">
                Override: {overrideModel.trim()}
              </Badge>
            )}
            {known?.hold && <Badge variant="warning">{known.hold.describe}</Badge>}
          </div>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={index === 0}
            disabledReason="Already first in the chain"
            aria-label={`Move ${row.backend} up`}
            onClick={() => onMove(index - 1)}
          >
            <ArrowUp className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={index + 1 >= total}
            disabledReason="Already last in the chain"
            aria-label={`Move ${row.backend} down`}
            onClick={() => onMove(index + 1)}
          >
            <ArrowDown className="size-3.5" aria-hidden="true" />
          </Button>
          {(dialFields.length > 0 || dialOverrideCount > 0) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
            >
              <SlidersHorizontal className="size-3.5" aria-hidden="true" />
              Dials{dialOverrideCount > 0 ? ` (${dialOverrideCount})` : ""}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove ${row.backend}`}
            onClick={onRemove}
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* Always-visible per-backend model override */}
      <div data-slot="agent-backend-model-override" className="border-t bg-muted/15 px-3 py-2.5">
        <Field
          label="Model override"
          hint={
            softwareCategory ? (
              <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span>
                  {known?.model
                    ? `Overrides backend default (${known.model}) for this agent.`
                    : "Overrides the backend's model for this agent."}
                </span>
                <button
                  type="button"
                  data-slot="agent-backend-models-refresh"
                  disabled={loadingModels}
                  onClick={() => void refreshLiveModels()}
                  className="text-foreground/80 hover:text-foreground inline-flex cursor-pointer items-center gap-1 underline underline-offset-4 disabled:opacity-50"
                >
                  <RefreshCw
                    className={`size-3 ${loadingModels ? "motion-safe:animate-spin" : ""}`}
                    aria-hidden="true"
                  />
                  Refresh models
                </button>
              </span>
            ) : known?.model ? (
              `Overrides backend default (${known.model}) for this agent.`
            ) : (
              "Leave blank to use backend default."
            )
          }
        >
          {(control) =>
            modelChoices ? (
              <div className="space-y-2">
                <Select
                  {...control}
                  options={modelChoices.options}
                  value={modelSelectValue}
                  onValueChange={(next) => {
                    if (next === CUSTOM_MODEL_SENTINEL) {
                      setForceCustomModel(true);
                      return;
                    }
                    setForceCustomModel(false);
                    setOverride("model", next);
                  }}
                />
                {showCustomModelInput && (
                  <Input
                    mono
                    aria-label={`Custom model override for ${row.backend}`}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={known?.model || "Model id"}
                    value={overrideModel}
                    onChange={(e) => setOverride("model", e.target.value)}
                  />
                )}
              </div>
            ) : (
              <Input
                {...control}
                mono
                placeholder={known?.model ? `Backend default (${known.model})` : "Backend default"}
                value={overrideModel}
                onChange={(e) => setOverride("model", e.target.value)}
              />
            )
          }
        </Field>
      </div>

      {open && dialFields.length > 0 && (
        <div className="grid gap-3 border-t bg-muted/20 p-3 sm:grid-cols-2">
          {dialFields.map((field) => {
            const raw = overrides[field.name];
            const val = raw === undefined || raw === null ? "" : String(raw);
            return (
              <SchemaFieldControl
                key={field.name}
                field={field}
                value={val}
                onChange={(next) =>
                  setOverride(field.name, next, field.type === "number" || field.numeric)
                }
              />
            );
          })}
        </div>
      )}
    </li>
  );
}
