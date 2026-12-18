import { AlertTriangle, ChevronsUpDown, Plus } from "lucide-react";
import { Link } from "react-router-dom";

import { Button, Field, Select, cn } from "@design-system/ui";

import {
  moveItem,
  type AgentDraft,
  type AgentFormField,
  type AgentFormSpec,
  type LlmBackend,
} from "../../../lib/agents";
import { newLlmBackendHref } from "../../../lib/llm-backends";
import { Section } from "../shared";
import { BackendChainRow } from "./BackendChainRow";
import { SchemaFieldControl } from "./SchemaFieldControl";

export function BackendsRuntimeSection({
  source,
  spec,
  draft,
  runtime,
  runtimeOptions,
  runtimeFields,
  llmBackends,
  llmBackendsLoaded,
  availableBackendsCount,
  hasNoLlmBackends,
  agentMissingLlmBackend,
  onOpenBackendPicker,
  onUpdate,
  onSetArg,
}: {
  source?: string;
  spec?: AgentFormSpec | null;
  draft: AgentDraft;
  runtime: string;
  runtimeOptions: Array<{ value: string; label: string }>;
  runtimeFields: AgentFormField[];
  llmBackends: LlmBackend[];
  llmBackendsLoaded: boolean;
  availableBackendsCount: number;
  hasNoLlmBackends: boolean;
  agentMissingLlmBackend: boolean;
  onOpenBackendPicker: () => void;
  onUpdate: (patch: Partial<AgentDraft>) => void;
  onSetArg: (name: string, value: string) => void;
}) {
  return (
    <>
      <Section
        title="LLM backends"
        hint={
          <>
            Ordered LLM backends this agent may answer on, best first. When one hits a quota hold,
            the run falls through to the next without losing context. Manage logins in{" "}
            <Link
              to="/settings/llm-backends"
              className="text-foreground underline underline-offset-4"
            >
              LLM backends settings
            </Link>
            .
          </>
        }
      >
        {draft.backends.length > 0 && (
          <ol className="space-y-2">
            {draft.backends.map((row, index) => (
              <BackendChainRow
                key={`${row.backend}-${index}`}
                source={source}
                row={row}
                index={index}
                total={draft.backends.length}
                known={llmBackends.find((b) => b.id === row.backend)}
                spec={spec}
                onMove={(to) => onUpdate({ backends: moveItem(draft.backends, index, to) })}
                onRemove={() =>
                  onUpdate({ backends: draft.backends.filter((_, i) => i !== index) })
                }
                onUpdateOverrides={(overrides) =>
                  onUpdate({
                    backends: draft.backends.map((item, i) =>
                      i === index ? { ...item, overrides } : item,
                    ),
                  })
                }
              />
            ))}
          </ol>
        )}

        {hasNoLlmBackends ? (
          <div
            role="alert"
            data-slot="agent-editor-no-llm-backends"
            className="border-warning/40 bg-warning/10 flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <AlertTriangle className="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <p className="text-xs leading-relaxed">
                <span className="font-medium">No LLM backends are set up yet.</span> This agent will
                not work until you configure at least one LLM backend and add it here.
              </p>
            </div>
            <Button asChild size="sm" variant="outline" className="shrink-0">
              <Link to={newLlmBackendHref()}>
                <Plus className="size-3.5" aria-hidden="true" />
                Set up LLM backend
              </Link>
            </Button>
          </div>
        ) : (
          <>
            {agentMissingLlmBackend ? (
              <div
                role="alert"
                data-slot="agent-editor-missing-llm-backend"
                className="border-warning/40 bg-warning/10 flex items-start gap-2.5 rounded-lg border px-4 py-3 text-xs leading-relaxed"
              >
                <AlertTriangle className="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
                <p>
                  <span className="font-medium">No working LLM backend in the chain.</span> Pick an
                  LLM backend below and save so this agent can run.
                </p>
              </div>
            ) : (
              draft.backends.length === 0 && (
                <p className="text-muted-foreground rounded-lg border border-dashed px-4 py-3 text-sm">
                  No LLM backends in the chain yet — this agent will run on the legacy runtime
                  configured below.
                </p>
              )
            )}

            <button
              type="button"
              data-slot="agent-add-backend-trigger"
              disabled={!llmBackendsLoaded}
              onClick={onOpenBackendPicker}
              className={cn(
                "border-input bg-background hover:bg-muted/40 focus-visible:ring-ring/50 flex h-9 w-full cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 text-left text-sm shadow-2xs transition-colors outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-50",
              )}
            >
              <span className="flex min-w-0 items-center gap-2">
                <Plus className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                <span className="text-muted-foreground truncate">
                  {!llmBackendsLoaded
                    ? "Loading LLM backends…"
                    : draft.backends.length === 0
                      ? `Select LLM backend… (${llmBackends.length} available)`
                      : availableBackendsCount > 0
                        ? `Add another LLM backend… (${availableBackendsCount} more available)`
                        : `Manage LLM backends (${draft.backends.length} in chain)`}
                </span>
              </span>
              <ChevronsUpDown
                className="text-muted-foreground size-4 shrink-0 opacity-70"
                aria-hidden="true"
              />
            </button>
          </>
        )}
      </Section>

      <Section
        title="Runtime"
        hint={
          draft.backends.length > 0
            ? `Execution settings for ${runtime || "the first backend's runtime"}. Model and login come from the chain above.`
            : "How this agent is executed when no LLM backend chain is configured."
        }
      >
        <div className="grid gap-x-5 gap-y-4 sm:grid-cols-2">
          {draft.backends.length === 0 && (
            <Field label="Runtime" className="sm:col-span-2">
              {(control) => (
                <Select
                  {...control}
                  name="backend"
                  options={runtimeOptions}
                  value={draft.backend}
                  onValueChange={(value) => onUpdate({ backend: value })}
                />
              )}
            </Field>
          )}

          {runtimeFields.map((field) => (
            <SchemaFieldControl
              key={field.name}
              field={field}
              value={draft.argumentValues[field.name] ?? ""}
              onChange={(value) => onSetArg(field.name, value)}
            />
          ))}
        </div>
      </Section>
    </>
  );
}
