import { SlidersHorizontal, X } from "lucide-react";
import {
  Controller,
  type Control,
  type UseFormGetValues,
  type UseFormRegister,
  type UseFormSetValue,
} from "react-hook-form";

import { Button, Field, Input, Select, Switch, Textarea, cn } from "@design-system/ui";

import {
  ADI_HARNESS,
  CONTEXT_PRESETS,
  type AgentFormField,
  type CredentialFieldName,
  type LlmBackendDraft,
} from "../../../lib/llm-backends";
import { Disclosure } from "../shared";
import { FailoverRulesDisclosure } from "./FailoverRulesDisclosure";
import { SchemaControl } from "./SchemaControl";

export function AdvancedSettingsDisclosure({
  control,
  register,
  getValues,
  setValue,
  draft,
  runtime,
  provider,
  runtimeOptions,
  advancedSummary,
  advancedCredentialFields,
  dialFields,
  strayDials,
  configuredDialCount,
  credentialValue,
  onRuntimeChange,
  onCredentialChange,
}: {
  control: Control<LlmBackendDraft>;
  register: UseFormRegister<LlmBackendDraft>;
  getValues: UseFormGetValues<LlmBackendDraft>;
  setValue: UseFormSetValue<LlmBackendDraft>;
  draft: LlmBackendDraft;
  runtime: string;
  provider: string;
  runtimeOptions: Array<{ value: string; label: string }>;
  advancedSummary: string;
  advancedCredentialFields: AgentFormField[];
  dialFields: AgentFormField[];
  strayDials: Array<[string, string]>;
  configuredDialCount: number;
  credentialValue: (name: CredentialFieldName) => string;
  onRuntimeChange: (nextRuntime: string) => void;
  onCredentialChange: (name: CredentialFieldName, nextValue: string) => void;
}) {
  return (
    <Disclosure
      slot="llm-advanced-section"
      title="Advanced settings"
      icon={
        <SlidersHorizontal className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
      }
      summary={advancedSummary}
      hint="Optional runtime mode, login overrides, context window, model dials, failover rules and recovery probe."
      defaultOpen={false}
      contentClassName="space-y-5"
    >
      <div className="grid gap-x-5 gap-y-5 sm:grid-cols-2">
        <Field
          label="Runtime"
          hint="Execution engine (e.g. headless harness/process vs interactive pty)."
        >
          {(controlProps) => (
            <Controller
              control={control}
              name="runtime"
              render={({ field }) => (
                <Select
                  {...controlProps}
                  name={field.name}
                  required
                  options={runtimeOptions}
                  value={field.value}
                  onValueChange={onRuntimeChange}
                  onBlur={field.onBlur}
                />
              )}
            />
          )}
        </Field>

        <Field
          label="Context window (tokens)"
          hint="Leave blank if unknown — an unstated window warns about nothing."
        >
          {(controlProps) => (
            <div className="space-y-2">
              <Input
                {...controlProps}
                mono
                inputMode="numeric"
                autoComplete="off"
                placeholder="200000"
                {...register("contextTokens")}
              />
              <div className="flex flex-wrap gap-1.5">
                {CONTEXT_PRESETS.map((preset) => {
                  const active = draft.contextTokens.trim() === String(preset.value);
                  return (
                    <button
                      key={preset.value}
                      type="button"
                      aria-pressed={active}
                      className={cn(
                        "focus-visible:ring-ring cursor-pointer rounded-md border px-2 py-0.5 text-xs tabular-nums transition-colors outline-none focus-visible:ring-2",
                        active
                          ? "bg-accent text-accent-foreground border-foreground/30"
                          : "bg-muted/50 text-muted-foreground hover:text-foreground border-transparent",
                      )}
                      onClick={() =>
                        setValue("contextTokens", active ? "" : String(preset.value), {
                          shouldDirty: true,
                        })
                      }
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </Field>

        {advancedCredentialFields.map((field) => (
          <SchemaControl
            key={field.name}
            field={field}
            value={credentialValue(field.name as CredentialFieldName)}
            onChange={(next) => onCredentialChange(field.name as CredentialFieldName, next)}
            slotPrefix="cred"
          />
        ))}
      </div>

      <div className="space-y-3 pt-1">
        {/* Model dials */}
        <Disclosure
          slot="llm-dials-section"
          title="Model dials"
          summary={
            configuredDialCount > 0 ? `${configuredDialCount} configured` : "Runtime defaults"
          }
          hint="How hard the model thinks or samples. An agent row can override any of these for itself."
          defaultOpen={configuredDialCount > 0}
          contentClassName="space-y-5"
        >
          {dialFields.length > 0 ? (
            <div className="grid gap-x-5 gap-y-5 sm:grid-cols-2">
              {dialFields.map((field) => (
                <SchemaControl
                  key={field.name}
                  field={field}
                  value={draft.dials[field.name] ?? ""}
                  onChange={(next) => {
                    const updated = { ...getValues("dials") };
                    if (next.trim()) updated[field.name] = next;
                    else delete updated[field.name];
                    setValue("dials", updated, { shouldDirty: true });
                  }}
                  slotPrefix="dial"
                />
              ))}
            </div>
          ) : runtime === ADI_HARNESS && !provider ? (
            <p className="text-muted-foreground text-xs">
              Pick a provider above to see its sampling and reasoning dials.
            </p>
          ) : (
            <p className="text-muted-foreground text-xs">
              This runtime declares no extra dials. Custom parameters can still be added as JSON
              below.
            </p>
          )}

          {strayDials.length > 0 && (
            <div className="space-y-2 border-t pt-3">
              <p className="text-muted-foreground text-xs">
                Set on this backend, though not declared by{" "}
                <code className="font-mono">{runtime}</code> — preserved as written:
              </p>
              <div className="space-y-2">
                {strayDials.map(([name, val]) => (
                  <div key={name} className="flex items-center gap-2">
                    <code className="w-36 shrink-0 truncate font-mono text-xs">{name}</code>
                    <Input
                      mono
                      size="sm"
                      aria-label={`Dial ${name}`}
                      value={val}
                      onChange={(event) =>
                        setValue(
                          "dials",
                          { ...getValues("dials"), [name]: event.target.value },
                          { shouldDirty: true },
                        )
                      }
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove dial ${name}`}
                      onClick={() => {
                        const next = { ...getValues("dials") };
                        delete next[name];
                        setValue("dials", next, { shouldDirty: true });
                      }}
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          )}

          <Field
            label="Extra dials (JSON)"
            hint="Optional JSON object for parameters without a control above (for example lists or new flags)."
          >
            {(controlProps) => (
              <Textarea
                {...controlProps}
                mono
                rows={3}
                spellCheck={false}
                placeholder='{ "stop": ["\n\n"] }'
                {...register("extraDials")}
              />
            )}
          </Field>
        </Disclosure>

        {/* Failover & limit rules */}
        <FailoverRulesDisclosure rules={draft.rules} getValues={getValues} setValue={setValue} />

        {/* Recovery probe */}
        <Disclosure
          slot="llm-probe-section"
          title="Recovery probe"
          summary={draft.probeOn ? "Enabled" : "Off"}
          hint="When a hold's timer expires, the background prober sends one tiny request to verify the backend is back before chats switch to it."
          defaultOpen={draft.probeOn}
          contentClassName="space-y-5"
        >
          <div className="flex items-center gap-3">
            <Controller
              control={control}
              name="probeOn"
              render={({ field }) => (
                <Switch
                  name={field.name}
                  aria-label="Probe this backend when its hold is due"
                  checked={field.value}
                  onCheckedChange={field.onChange}
                />
              )}
            />
            <span className="text-sm">Probe this backend when its hold is due</span>
          </div>
          {draft.probeOn && (
            <div className="grid gap-x-5 gap-y-5 sm:grid-cols-2">
              <Field
                label="Probe model"
                hint="Optional cheaper model on the same login; blank probes the backend's own model."
              >
                {(controlProps) => (
                  <Input
                    {...controlProps}
                    mono
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Backend's own model"
                    {...register("probeModel")}
                  />
                )}
              </Field>
              <Field label="Probe prompt" hint="A couple of tokens; the reply is discarded.">
                {(controlProps) => (
                  <Input
                    {...controlProps}
                    autoComplete="off"
                    placeholder="ok"
                    {...register("probePrompt")}
                  />
                )}
              </Field>
            </div>
          )}
        </Disclosure>
      </div>
    </Disclosure>
  );
}
