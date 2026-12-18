import { RefreshCw } from "lucide-react";
import {
  Controller,
  type Control,
  type UseFormRegister,
  type UseFormSetValue,
} from "react-hook-form";
import { Link } from "react-router-dom";

import { Field, Input, Select, cn } from "@design-system/ui";

import {
  CUSTOM_MODEL_SENTINEL,
  PROVIDER_KEY_DEFAULTS,
  cliModelSelectOptions,
  llmBackendHref,
  softwareCategoryForRuntime,
  softwareInstallChoices,
  type AgentFormField,
  type CredentialFieldName,
  type LlmBackend,
  type LlmBackendDraft,
} from "../../../lib/llm-backends";
import type { Secret } from "../../../lib/secrets";
import { newSoftwareHref, softwareHref } from "../../../lib/software";
import { SecretSelectField } from "../SecretSelectField";
import { Section } from "../shared";
import { SchemaControl } from "./SchemaControl";

type SoftwareCategoryInfo = NonNullable<ReturnType<typeof softwareCategoryForRuntime>>;
type SoftwareChoicesInfo = ReturnType<typeof softwareInstallChoices>;
type LiveModels = Parameters<typeof cliModelSelectOptions>[0];

export function BackendSetupSection({
  isEditing,
  control,
  register,
  setValue,
  draft,
  runtime,
  runtimeOptions,
  runtimeModelPlaceholder,
  softwareCategory,
  softwareChoices,
  softwarePending,
  showSecretSelect,
  showClaudeOauthSelect,
  providerDefaults,
  secrets,
  primaryCredentialFields,
  credentialFields,
  credentialValue,
  unreadCredentials,
  sharedWith,
  liveModels,
  modelsSource,
  loadingModels,
  modelSuggestions,
  forceCustomModel,
  savingSecret,
  secretFeedback,
  onAutoIdentityClear,
  onAutoModelClear,
  onForceCustomModelChange,
  onRuntimeChange,
  onCredentialChange,
  onRefreshLiveModels,
  onSaveInlineSecret,
  onClearTest,
}: {
  isEditing: boolean;
  control: Control<LlmBackendDraft>;
  register: UseFormRegister<LlmBackendDraft>;
  setValue: UseFormSetValue<LlmBackendDraft>;
  draft: LlmBackendDraft;
  runtime: string;
  runtimeOptions: Array<{ value: string; label: string }>;
  runtimeModelPlaceholder?: string;
  softwareCategory: SoftwareCategoryInfo | null;
  softwareChoices: SoftwareChoicesInfo | null;
  softwarePending: boolean;
  showSecretSelect: boolean;
  showClaudeOauthSelect: boolean;
  providerDefaults: (typeof PROVIDER_KEY_DEFAULTS)[string] | undefined;
  secrets: Secret[];
  primaryCredentialFields: AgentFormField[];
  credentialFields: AgentFormField[];
  credentialValue: (name: CredentialFieldName) => string;
  unreadCredentials: CredentialFieldName[];
  sharedWith: LlmBackend[];
  liveModels?: LiveModels;
  modelsSource?: string;
  loadingModels: boolean;
  modelSuggestions: string[];
  forceCustomModel: boolean;
  savingSecret: boolean;
  secretFeedback: { tone: "ok" | "err"; text: string } | null;
  onAutoIdentityClear: () => void;
  onAutoModelClear: () => void;
  onForceCustomModelChange: (next: boolean) => void;
  onRuntimeChange: (nextRuntime: string) => void;
  onCredentialChange: (name: CredentialFieldName, nextValue: string) => void;
  onRefreshLiveModels: () => void;
  onSaveInlineSecret: () => Promise<void>;
  onClearTest: () => void;
}) {
  return (
    <Section
      title="Setup"
      hint={
        softwareCategory
          ? `Pick the installed ${softwareCategory.label} and model. Custom settings files, dials and failover rules are tucked under Advanced settings.`
          : undefined
      }
    >
      <div className="grid gap-x-5 gap-y-5 sm:grid-cols-2">
        <Field
          label="Name"
          hint={
            isEditing
              ? "Filename in llm/backends/. Renaming re-points every agent and group that lists it."
              : "Short identifier agents and groups list it by (letters, digits, '.', '-' or '_')."
          }
        >
          {(controlProps) => (
            <Input
              {...controlProps}
              mono
              required
              autoComplete="off"
              spellCheck={false}
              placeholder="claude-sdk"
              {...register("id", {
                onChange: onAutoIdentityClear,
              })}
            />
          )}
        </Field>
        <Field label="Display label" hint="Optional human-friendly name shown in lists.">
          {(controlProps) => (
            <Input
              {...controlProps}
              autoComplete="off"
              placeholder="Claude Code · Opus"
              {...register("label", {
                onChange: onAutoIdentityClear,
              })}
            />
          )}
        </Field>

        {!runtime && (
          <Field
            label="Runtime"
            hint="Or pick one of the Quick setup presets above to prefill everything automatically."
            className="sm:col-span-2"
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
        )}

        {/* OAuth token env selector for Claude Code SDK (Automatic by default) */}
        {showClaudeOauthSelect && (
          <SecretSelectField
            className="sm:col-span-2"
            label="OAuth token env"
            fieldName="apiKeyEnv"
            inlineFieldName="inlineApiKey"
            slotPrefix="llm-secret"
            saveButtonSlot="llm-save-secret-now"
            secrets={secrets}
            value={draft.apiKeyEnv}
            onChange={(next) => onCredentialChange("api_key_env", next)}
            suggestedName="CLAUDE_CODE_OAUTH_TOKEN"
            emptyOptionLabel="Automatic"
            emptyOptionDescription="Use your local Claude Code login or global CLAUDE_CODE_OAUTH_TOKEN secret."
            valueLabel="OAuth token"
            inlineValue={draft.inlineApiKey}
            onInlineValueChange={(next) => setValue("inlineApiKey", next, { shouldDirty: true })}
            valuePlaceholder="sk-ant-oat01-…"
            onSaveInlineSecret={onSaveInlineSecret}
            savingSecret={savingSecret}
            feedback={secretFeedback}
          />
        )}

        {/* Installed CLI installation picker for Claude Code SDK / Claude CLI / Codex / Antigravity */}
        {softwareCategory && softwareChoices && (
          <Field
            label={softwareCategory.label}
            hint={
              <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                {softwareChoices.missingSelected ? (
                  <span className="text-destructive">
                    Saved installation is missing — pick another source or switch to Auto.
                  </span>
                ) : softwareChoices.effectiveInstall ? (
                  <code data-slot="llm-software-path" className="font-mono text-[11px] break-all">
                    {softwareChoices.effectiveInstall.path}
                  </code>
                ) : softwarePending ? (
                  <span>Checking installed software…</span>
                ) : (
                  <span>
                    Not detected on this machine (searched for{" "}
                    <code className="font-mono">{softwareCategory.binary}</code>).
                  </span>
                )}
                <Link
                  to={
                    softwareChoices.installs.length === 0
                      ? newSoftwareHref(softwareCategory.slug)
                      : softwareHref()
                  }
                  data-slot="llm-software-manage"
                  className="text-foreground/80 hover:text-foreground underline underline-offset-4"
                >
                  {softwareChoices.installs.length === 0
                    ? "Add path manually"
                    : "Manage installed software"}
                </Link>
              </span>
            }
          >
            {(controlProps) => (
              <Controller
                control={control}
                name="software"
                render={({ field }) => (
                  <Select
                    {...controlProps}
                    name={field.name}
                    options={softwareChoices.options}
                    value={field.value}
                    onValueChange={(next) => {
                      field.onChange(next);
                      onClearTest();
                    }}
                    onBlur={field.onBlur}
                  />
                )}
              />
            )}
          </Field>
        )}

        {/* Essential login fields (Provider, and Ollama Base URL) */}
        {primaryCredentialFields.map((field) => (
          <SchemaControl
            key={field.name}
            field={field}
            value={credentialValue(field.name as CredentialFieldName)}
            onChange={(next) => onCredentialChange(field.name as CredentialFieldName, next)}
            slotPrefix="cred"
          />
        ))}

        {/* Model: live SDK select (with custom fallback) for CLI runtimes, free-text + chips for APIs */}
        {runtime &&
          (softwareCategory ? (
            (() => {
              const cliModelChoices = cliModelSelectOptions(
                liveModels,
                modelSuggestions,
                draft.model,
              );
              const showCustomInput = forceCustomModel || cliModelChoices.isCustom;
              const selectValue = showCustomInput
                ? CUSTOM_MODEL_SENTINEL
                : draft.model.trim() || cliModelChoices.options[0]?.value || "";
              const liveCount = liveModels?.length ?? 0;
              const fromSdk = modelsSource === "sdk" && liveCount > 0;
              return (
                <Field
                  label="Model"
                  hint={
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span data-slot="llm-models-source">
                        {loadingModels
                          ? "Querying SDK for models…"
                          : fromSdk
                            ? `From SDK · ${liveCount} ${liveCount === 1 ? "model" : "models"}`
                            : "Default model options"}
                      </span>
                      <button
                        type="button"
                        data-slot="llm-models-refresh"
                        disabled={loadingModels}
                        onClick={onRefreshLiveModels}
                        className="text-foreground/80 hover:text-foreground inline-flex cursor-pointer items-center gap-1 underline underline-offset-4 disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`size-3 ${loadingModels ? "motion-safe:animate-spin" : ""}`}
                          aria-hidden="true"
                        />
                        Refresh
                      </button>
                    </span>
                  }
                >
                  {(controlProps) => (
                    <div className="space-y-2">
                      <Select
                        {...controlProps}
                        name={showCustomInput ? "modelChoice" : "model"}
                        options={cliModelChoices.options}
                        value={selectValue}
                        onValueChange={(next) => {
                          onAutoModelClear();
                          onClearTest();
                          if (next === CUSTOM_MODEL_SENTINEL) {
                            onForceCustomModelChange(true);
                            return;
                          }
                          onForceCustomModelChange(false);
                          setValue("model", next, { shouldDirty: true });
                        }}
                      />
                      {showCustomInput && (
                        <Input
                          mono
                          aria-label="Custom model"
                          autoComplete="off"
                          spellCheck={false}
                          placeholder={runtimeModelPlaceholder || "model alias"}
                          {...register("model", {
                            onChange: () => {
                              onAutoModelClear();
                              onClearTest();
                            },
                          })}
                        />
                      )}
                    </div>
                  )}
                </Field>
              );
            })()
          ) : (
            <Field
              label="Model"
              hint="Tap a suggestion or type any model alias this runtime accepts."
            >
              {(controlProps) => (
                <div className="space-y-2">
                  <Input
                    {...controlProps}
                    mono
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={runtimeModelPlaceholder || "model alias"}
                    {...register("model", {
                      onChange: () => {
                        onAutoModelClear();
                        onClearTest();
                      },
                    })}
                  />
                  {modelSuggestions.length > 0 && (
                    <div data-slot="llm-model-suggestions" className="flex flex-wrap gap-1.5">
                      {modelSuggestions.map((suggestion) => {
                        const active = draft.model.trim() === suggestion;
                        return (
                          <button
                            key={suggestion}
                            type="button"
                            aria-pressed={active}
                            className={cn(
                              "focus-visible:ring-ring cursor-pointer rounded-md border px-2 py-0.5 font-mono text-xs transition-colors outline-none focus-visible:ring-2",
                              active
                                ? "bg-accent text-accent-foreground border-foreground/30"
                                : "bg-muted/50 text-muted-foreground hover:text-foreground border-transparent",
                            )}
                            onClick={() => {
                              onAutoModelClear();
                              setValue("model", active ? "" : suggestion, {
                                shouldDirty: true,
                              });
                              onClearTest();
                            }}
                          >
                            {suggestion}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </Field>
          ))}
      </div>

      {/* Inline Secrets selector & quick API key storage for API-key runtimes */}
      {showSecretSelect && (
        <SecretSelectField
          label="API key secret"
          fieldName="apiKeyEnv"
          inlineFieldName="inlineApiKey"
          slotPrefix="llm-secret"
          saveButtonSlot="llm-save-secret-now"
          secrets={secrets}
          value={draft.apiKeyEnv}
          onChange={(next) => onCredentialChange("api_key_env", next)}
          suggestedName={providerDefaults?.env}
          inlineValue={draft.inlineApiKey}
          onInlineValueChange={(next) => setValue("inlineApiKey", next, { shouldDirty: true })}
          valuePlaceholder={providerDefaults?.placeholder || "Paste API key…"}
          onSaveInlineSecret={onSaveInlineSecret}
          savingSecret={savingSecret}
          feedback={secretFeedback}
        />
      )}

      {runtime &&
        softwareCategory &&
        !draft.settings.trim() &&
        !(showClaudeOauthSelect && draft.apiKeyEnv.trim()) && (
          <p
            data-slot="llm-login-ambient"
            className="text-muted-foreground text-xs leading-relaxed"
          >
            Uses your local {softwareCategory.label} login.
            {credentialFields.some((f) => f.name === "settings")
              ? " Point to a separate settings file in Advanced settings to isolate accounts."
              : ""}
          </p>
        )}

      {unreadCredentials.length > 0 && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          {unreadCredentials.map((name, index) => (
            <span key={name}>
              {index > 0 ? ", " : ""}
              <code className="font-mono">{name}</code>
            </span>
          ))}{" "}
          {unreadCredentials.length === 1 ? "is" : "are"} set from another runtime that{" "}
          <code className="font-mono">{runtime}</code> does not read — saving clears{" "}
          {unreadCredentials.length === 1 ? "it" : "them"}.
        </p>
      )}

      {sharedWith.length > 0 && (
        <p
          data-slot="llm-shared-credential-note"
          className="text-muted-foreground text-xs leading-relaxed"
        >
          Shares a login with{" "}
          {sharedWith.slice(0, 4).map((item, index) => (
            <span key={item.id}>
              {index > 0 ? ", " : ""}
              <Link
                to={llmBackendHref(item.id)}
                className="text-foreground focus-visible:ring-ring rounded-sm font-mono underline-offset-4 outline-none hover:underline focus-visible:ring-2"
              >
                {item.id}
              </Link>
            </span>
          ))}
          {sharedWith.length > 4 ? ` and ${sharedWith.length - 4} more` : ""} — a login-wide hold
          pauses all of them together.
        </p>
      )}
    </Section>
  );
}
