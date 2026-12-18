import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useForm, type ResolverResult } from "react-hook-form";

import {
  ADI_HARNESS,
  CLAUDE_SDK_HARNESS,
  CREDENTIAL_FIELDS,
  PROVIDER_KEY_DEFAULTS,
  apiKeyEnvRole,
  applyBackendPreset,
  cloneDraft,
  draftOf,
  draftProblem,
  emptyDraft,
  fallbackFormSpec,
  fieldsFor,
  formatTokens,
  inlineSecretToStore,
  llmBackendModelsKey,
  loadLlmBackendModels,
  modelSuggestionsFor,
  saveBody,
  sharedCredentialBackends,
  softwareCategoryForRuntime,
  softwareInstallChoices,
  type AgentFormSpec,
  type BackendSetupPreset,
  type CredentialFieldName,
  type LlmBackend,
  type LlmBackendDraft,
  type SaveLlmBackend,
  type TestResult,
} from "../../lib/llm-backends";
import { loadSecrets, secretNameProblem, secretsKey, type SecretsState } from "../../lib/secrets";
import { settingsRequest } from "../../lib/settings-api";
import {
  SOFTWARE_STALE_TIME_MS,
  loadSoftware,
  readCachedSoftware,
  softwareKey,
} from "../../lib/software";
import { AdvancedSettingsDisclosure } from "./llm-backend-editor/AdvancedSettingsDisclosure";
import { BackendSetupSection } from "./llm-backend-editor/BackendSetupSection";
import { ConnectionTestFooter } from "./llm-backend-editor/ConnectionTestFooter";
import { QuickSetupPresets } from "./llm-backend-editor/QuickSetupPresets";

export { LlmGroupEditor } from "./llm-backend-editor/LlmGroupEditor";

/**
 * Guided create / edit form for one single LLM backend (login, model, dials, failover rules, and
 * recovery probe). Takes a snapshot on open so background polling never overwrites active typing.
 */
export function LlmBackendEditor({
  source,
  backends,
  spec: rawSpec,
  backend,
  cloneFrom,
  busy,
  testing,
  error,
  testResult,
  onSave,
  onTest,
  onClearTest,
}: {
  source?: string;
  backends: LlmBackend[];
  spec?: AgentFormSpec | null;
  /** The single backend being edited; absent when creating a new one. */
  backend?: LlmBackend;
  /** Optional existing single backend to prefill a new copy from. */
  cloneFrom?: LlmBackend;
  busy: boolean;
  testing: boolean;
  error: string | null;
  testResult: TestResult | null;
  onSave: (
    body: SaveLlmBackend,
    inlineSecret?: { name: string; value: string },
  ) => Promise<boolean>;
  onTest: (draft: SaveLlmBackend) => Promise<void>;
  onClearTest: () => void;
}) {
  const spec = rawSpec ?? fallbackFormSpec;
  const existingIds = backends.map((item) => item.id);
  const queryClient = useQueryClient();

  const [defaultValues] = useState<LlmBackendDraft>(() => {
    if (backend) return draftOf(backend, spec);
    if (cloneFrom) return cloneDraft(cloneFrom, existingIds, spec);
    return { ...emptyDraft, kind: "single" };
  });

  // Track whether the user has typed their own id/label so clicking another preset can still
  // update the suggested name cleanly until they customize it.
  const [autoIdentity, setAutoIdentity] = useState(!backend && !cloneFrom);
  const [autoModel, setAutoModel] = useState(!backend && !cloneFrom);
  const [forceCustomModel, setForceCustomModel] = useState(false);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [activePreset, setActivePreset] = useState<string | null>(null);
  const [savingSecret, setSavingSecret] = useState(false);
  const [secretFeedback, setSecretFeedback] = useState<{ tone: "ok" | "err"; text: string } | null>(
    null,
  );

  const {
    control,
    register,
    handleSubmit,
    watch,
    getValues,
    setValue,
    reset,
    clearErrors,
    formState: { errors },
  } = useForm<LlmBackendDraft>({
    defaultValues,
    mode: "onSubmit",
    reValidateMode: "onSubmit",
    resolver: (values): ResolverResult<LlmBackendDraft> => {
      const found = draftProblem(values, spec, {
        editingId: backend?.id,
        existingIds,
      });
      if (found) {
        return {
          values: {},
          errors: { root: { validate: { type: "validate", message: found } } },
        };
      }
      return { values, errors: {} };
    },
  });

  const draft = watch();
  const problem = errors.root?.validate?.message ?? null;

  // Which secret the current `apiKeyEnv` was chosen as — an API key or an OAuth token. Kept
  // across a detour through a runtime that reads neither, so switching away and back loses
  // nothing, while arriving at a role it was not chosen for clears the name instead of
  // reinterpreting it.
  const secretRole = useRef(apiKeyEnvRole(defaultValues.runtime.trim()));

  useEffect(() => {
    const subscription = watch(() => {
      clearErrors("root");
    });
    return () => subscription.unsubscribe();
  }, [watch, clearErrors]);

  // Read the machine's secrets (names only) so API-key backends can tell right inline whether
  // their key is already stored in Secrets — and let the user store one without leaving the form.
  const secretsQuery = useQuery({
    queryKey: secretsKey(source),
    queryFn: loadSecrets(source),
    staleTime: 30_000,
    retry: false,
  });
  const softwareQuery = useQuery({
    queryKey: softwareKey(source),
    queryFn: loadSoftware(source),
    initialData: () => readCachedSoftware(source),
    initialDataUpdatedAt: 0,
    staleTime: SOFTWARE_STALE_TIME_MS,
    retry: false,
  });
  const runtime = draft.runtime.trim();
  const provider = draft.provider.trim();
  const providerDefaults = provider ? PROVIDER_KEY_DEFAULTS[provider] : undefined;
  const showSecretSelect = runtime === ADI_HARNESS && !providerDefaults?.keyless;
  const showClaudeOauthSelect = runtime === CLAUDE_SDK_HARNESS;
  const storedSecretNames = useMemo(
    () =>
      new Set(
        (secretsQuery.data?.secrets ?? []).filter((item) => !item.project).map((item) => item.name),
      ),
    [secretsQuery.data],
  );
  const softwareCategory = softwareCategoryForRuntime(runtime);
  const softwareChoices = softwareCategory
    ? softwareInstallChoices(softwareQuery.data, softwareCategory.slug, draft.software)
    : null;

  // Query the installed SDK/CLI (Claude Code, Codex, Antigravity) for live available models.
  const modelsApiKeyEnv = showClaudeOauthSelect ? draft.apiKeyEnv.trim() : "";
  const modelsQueryKey = llmBackendModelsKey(
    source,
    runtime,
    draft.software.trim(),
    draft.settings.trim(),
    modelsApiKeyEnv,
  );
  const modelsQuery = useQuery({
    queryKey: modelsQueryKey,
    queryFn: loadLlmBackendModels(source, {
      runtime,
      software: draft.software.trim(),
      settings: draft.settings.trim(),
      apiKeyEnv: modelsApiKeyEnv,
    }),
    enabled: !!softwareCategory,
    staleTime: 60_000,
    retry: false,
  });

  // When creating a new CLI backend via quick-setup and the live SDK returns a default model
  // (e.g. Codex returning `gpt-6.1-terra` when the static fallback was `gpt-5-codex`), snap to
  // the SDK's default until the user picks a model explicitly.
  useEffect(() => {
    if (backend || !autoModel || !softwareCategory) return;
    if (modelsQuery.data?.source !== "sdk") return;
    const live = modelsQuery.data.models;
    if (!live.length) return;
    const current = getValues("model").trim();
    if (current && live.some((m) => m.id === current)) return;
    const preferred = live.find((m) => m.is_default) ?? live[0];
    if (preferred && preferred.id !== current) {
      setValue("model", preferred.id, { shouldDirty: false });
    }
  }, [backend, autoModel, softwareCategory, modelsQuery.data, getValues, setValue]);

  const credentialFields = runtime ? fieldsFor(spec, "credential", runtime, provider) : [];
  const dialFields = runtime ? fieldsFor(spec, "dial", runtime, provider) : [];
  const declaredDialNames = new Set(dialFields.map((field) => field.name));
  const strayDials = Object.entries(draft.dials).filter(
    ([name, value]) => !declaredDialNames.has(name) && value.trim().length > 0,
  );
  const configuredDialCount =
    Object.values(draft.dials).filter((value) => value.trim().length > 0).length +
    (draft.extraDials.trim() ? 1 : 0);

  // Split login fields into what is essential up front vs what belongs in Advanced settings:
  // - On `harness:adi`, `provider` (and `base_url` for local Ollama) stay up front, and
  //   `api_key_env` is handled directly up front by `SecretSelectField` (unless keyless);
  //   endpoint `base_url` overrides live in Advanced.
  // - On CLI runtimes (Claude Code SDK, Antigravity, Codex, Claude CLI), the Installed Software
  //   select + Model stay up front; `settings` file override lives cleanly in Advanced settings.
  const primaryCredentialFields = credentialFields.filter(
    (field) =>
      field.name === "provider" ||
      (field.name === "base_url" && Boolean(PROVIDER_KEY_DEFAULTS[provider]?.primaryBaseUrl)),
  );
  const advancedCredentialFields = credentialFields.filter(
    (field) =>
      !primaryCredentialFields.some((primary) => primary.name === field.name) &&
      !((showSecretSelect || showClaudeOauthSelect) && field.name === "api_key_env"),
  );

  const parsedContext = Number.parseInt(draft.contextTokens.trim(), 10);
  const advancedSummaryParts: string[] = [];
  if (runtime) advancedSummaryParts.push(runtime);
  if (draft.settings.trim() && credentialFields.some((f) => f.name === "settings")) {
    advancedSummaryParts.push("settings file");
  }
  if (Number.isFinite(parsedContext) && parsedContext > 0) {
    advancedSummaryParts.push(`${formatTokens(parsedContext)} context`);
  }
  if (configuredDialCount > 0) {
    advancedSummaryParts.push(
      `${configuredDialCount} ${configuredDialCount === 1 ? "dial" : "dials"}`,
    );
  }
  if (draft.rules.length > 0) {
    advancedSummaryParts.push(
      `${draft.rules.length} ${draft.rules.length === 1 ? "rule" : "rules"}`,
    );
  }
  if (draft.probeOn) {
    advancedSummaryParts.push("probe on");
  }
  const advancedSummary = advancedSummaryParts.join(" · ");

  const unreadCredentials = CREDENTIAL_FIELDS.filter(
    (name) =>
      !credentialFields.some((field) => field.name === name) &&
      !(showClaudeOauthSelect && name === "api_key_env"),
  ).filter((name) => {
    const value =
      name === "settings"
        ? draft.settings
        : name === "provider"
          ? draft.provider
          : name === "base_url"
            ? draft.baseUrl
            : draft.apiKeyEnv;
    return value.trim().length > 0;
  });

  const runtimeOptions = [
    { value: "", label: "— pick a runtime —" },
    ...spec.backends.map((item) => ({ value: item.id, label: item.label })),
    ...(runtime && !spec.backends.some((item) => item.id === runtime)
      ? [{ value: runtime, label: runtime }]
      : []),
  ];

  const runtimeMeta = spec.backends.find((item) => item.id === runtime);
  const modelSuggestions = runtime ? modelSuggestionsFor(spec, runtime, provider) : [];
  const sharedWith = sharedCredentialBackends(draft, backends, backend?.id);

  const currentBody = saveBody(draft, spec, backend?.id);
  const initialBody = backend ? saveBody(draftOf(backend, spec), spec, backend.id) : null;
  const changed =
    !backend || !!draft.inlineApiKey || JSON.stringify(currentBody) !== JSON.stringify(initialBody);

  function pickPreset(preset: BackendSetupPreset) {
    const next = applyBackendPreset(getValues(), preset, existingIds, autoIdentity);
    reset(next);
    secretRole.current = apiKeyEnvRole(next.runtime);
    setActivePreset(preset.id);
    setAutoModel(true);
    setForceCustomModel(false);
    setSecretFeedback(null);
    onClearTest();
  }

  function handleRuntimeChange(nextRuntime: string) {
    const previousCategory = softwareCategoryForRuntime(getValues("runtime"))?.slug ?? null;
    const nextCategory = softwareCategoryForRuntime(nextRuntime)?.slug ?? null;
    setValue("runtime", nextRuntime, { shouldDirty: true });
    const nextRole = apiKeyEnvRole(nextRuntime);
    if (nextRole) {
      if (secretRole.current !== nextRole) {
        setValue("apiKeyEnv", "", { shouldDirty: true });
        setValue("inlineApiKey", "");
        setSecretFeedback(null);
      }
      secretRole.current = nextRole;
    }
    if (previousCategory !== nextCategory) {
      setValue("software", "", { shouldDirty: true });
      setForceCustomModel(false);
      if (nextCategory === "claude-code" && !getValues("model").trim()) {
        setValue("model", "opus", { shouldDirty: true });
      }
    }
    onClearTest();
  }

  async function refreshLiveModels() {
    if (!softwareCategory || refreshingModels) return;
    setRefreshingModels(true);
    try {
      const controller = new AbortController();
      const fresh = await loadLlmBackendModels(source, {
        runtime,
        software: getValues("software").trim(),
        settings: getValues("settings").trim(),
        apiKeyEnv: showClaudeOauthSelect ? getValues("apiKeyEnv").trim() : "",
        refresh: true,
      })({ signal: controller.signal });
      queryClient.setQueryData(modelsQueryKey, fresh);
    } catch {
      // Non-fatal: keep existing options.
    } finally {
      setRefreshingModels(false);
    }
  }

  // A pasted value belongs to the name it was typed under. The paste field disappears as soon as
  // the name points at a stored secret, so a value left behind would be saved, unseen, over it.
  function renameSecret(nextName: string) {
    if (nextName.trim() !== getValues("apiKeyEnv").trim()) {
      setValue("inlineApiKey", "");
    }
    setValue("apiKeyEnv", nextName, { shouldDirty: true });
  }

  function handleCredentialChange(name: CredentialFieldName, nextValue: string) {
    setSecretFeedback(null);
    onClearTest();
    if (name === "settings") {
      setValue("settings", nextValue, { shouldDirty: true });
      return;
    }
    if (name === "base_url") {
      setValue("baseUrl", nextValue, { shouldDirty: true });
      return;
    }
    if (name === "api_key_env") {
      renameSecret(nextValue);
      return;
    }
    // Changing `provider` on `harness:adi` smartly updates default `api_key_env` / `base_url`
    // only when they are empty or still hold the previous provider's default.
    const previousProvider = getValues("provider");
    const previousEnv = getValues("apiKeyEnv").trim();
    const previousBaseUrl = getValues("baseUrl").trim();
    const previousDefaults = PROVIDER_KEY_DEFAULTS[previousProvider];
    const previousDefaultEnv = previousDefaults?.env ?? "";
    const previousDefaultBaseUrl = previousDefaults?.baseUrl ?? "";
    const nextDefaults = PROVIDER_KEY_DEFAULTS[nextValue];
    setValue("provider", nextValue, { shouldDirty: true });
    if (nextDefaults && (!previousEnv || previousEnv === previousDefaultEnv)) {
      renameSecret(nextDefaults.env);
    }
    if (
      !previousBaseUrl ||
      (previousDefaultBaseUrl && previousBaseUrl === previousDefaultBaseUrl)
    ) {
      setValue("baseUrl", nextDefaults?.baseUrl ?? "", { shouldDirty: true });
    }
  }

  function credentialValue(name: CredentialFieldName): string {
    if (name === "settings") return draft.settings;
    if (name === "provider") return draft.provider;
    if (name === "base_url") return draft.baseUrl;
    return draft.apiKeyEnv;
  }

  async function saveInlineSecretNow() {
    const envName = getValues("apiKeyEnv").trim();
    const keyValue = getValues("inlineApiKey");
    const nameError = secretNameProblem(envName);
    if (nameError) {
      setSecretFeedback({ tone: "err", text: nameError });
      return;
    }
    if (!keyValue) {
      setSecretFeedback({
        tone: "err",
        text: showClaudeOauthSelect ? "Paste the OAuth token first." : "Paste the API key first.",
      });
      return;
    }
    setSavingSecret(true);
    setSecretFeedback(null);
    try {
      const fresh = await settingsRequest<SecretsState>(source, "/secrets/set", {
        name: envName,
        project: null,
        value: keyValue,
        description: `${showClaudeOauthSelect ? "OAuth token" : "API key"} for ${getValues("label").trim() || getValues("id").trim() || "LLM backend"}`,
      });
      await queryClient.cancelQueries({ queryKey: secretsKey(source) });
      queryClient.setQueryData(secretsKey(source), fresh);
      if (showClaudeOauthSelect) {
        void queryClient.invalidateQueries({ queryKey: modelsQueryKey });
      }
      setValue("inlineApiKey", "");
      setSecretFeedback({
        tone: "ok",
        text: `Stored ${envName} encrypted in Secrets. You can test the connection now.`,
      });
    } catch (cause) {
      setSecretFeedback({
        tone: "err",
        text: cause instanceof Error ? cause.message : "Couldn’t store the secret.",
      });
    } finally {
      setSavingSecret(false);
    }
  }

  async function runConnectionTest() {
    const values = getValues();
    const issue = draftProblem(values, spec, { forTest: true });
    if (issue) {
      setSecretFeedback({ tone: "err", text: issue });
      return;
    }
    const payload = saveBody(values, spec, backend?.id);
    if (!payload.id) payload.id = "test";
    await onTest(payload);
  }

  const canTest = !!runtime && !testing && !busy;
  const testDisabledReason = !runtime
    ? "Pick a runtime first to test this backend."
    : testing
      ? "Testing this backend…"
      : "Wait for the current action to finish.";

  return (
    <form
      data-slot="llm-backend-form"
      aria-busy={busy || testing}
      noValidate
      className="space-y-8"
      onSubmit={handleSubmit(async (values) => {
        await onSave(
          saveBody(values, spec, backend?.id),
          inlineSecretToStore(values, storedSecretNames),
        );
      })}
    >
      {!backend && <QuickSetupPresets activePreset={activePreset} onPickPreset={pickPreset} />}

      <BackendSetupSection
        isEditing={Boolean(backend)}
        control={control}
        register={register}
        setValue={setValue}
        draft={draft}
        runtime={runtime}
        runtimeOptions={runtimeOptions}
        runtimeModelPlaceholder={runtimeMeta?.model_placeholder}
        softwareCategory={softwareCategory}
        softwareChoices={softwareChoices}
        softwarePending={softwareQuery.isPending}
        showSecretSelect={showSecretSelect}
        showClaudeOauthSelect={showClaudeOauthSelect}
        providerDefaults={providerDefaults}
        secrets={secretsQuery.data?.secrets ?? []}
        primaryCredentialFields={primaryCredentialFields}
        credentialFields={credentialFields}
        credentialValue={credentialValue}
        unreadCredentials={unreadCredentials}
        sharedWith={sharedWith}
        liveModels={modelsQuery.data?.models}
        modelsSource={modelsQuery.data?.source}
        loadingModels={modelsQuery.isFetching || refreshingModels}
        modelSuggestions={modelSuggestions}
        forceCustomModel={forceCustomModel}
        savingSecret={savingSecret}
        secretFeedback={secretFeedback}
        onAutoIdentityClear={() => setAutoIdentity(false)}
        onAutoModelClear={() => setAutoModel(false)}
        onForceCustomModelChange={setForceCustomModel}
        onRuntimeChange={handleRuntimeChange}
        onCredentialChange={handleCredentialChange}
        onRefreshLiveModels={() => void refreshLiveModels()}
        onSaveInlineSecret={saveInlineSecretNow}
        onClearTest={onClearTest}
      />

      {runtime && (
        <AdvancedSettingsDisclosure
          control={control}
          register={register}
          getValues={getValues}
          setValue={setValue}
          draft={draft}
          runtime={runtime}
          provider={provider}
          runtimeOptions={runtimeOptions}
          advancedSummary={advancedSummary}
          advancedCredentialFields={advancedCredentialFields}
          dialFields={dialFields}
          strayDials={strayDials}
          configuredDialCount={configuredDialCount}
          credentialValue={credentialValue}
          onRuntimeChange={handleRuntimeChange}
          onCredentialChange={handleCredentialChange}
        />
      )}

      <ConnectionTestFooter
        isEditing={Boolean(backend)}
        busy={busy}
        testing={testing}
        changed={changed}
        canTest={canTest}
        testDisabledReason={testDisabledReason}
        testResult={testResult}
        error={problem ?? error}
        onTest={() => void runConnectionTest()}
      />
    </form>
  );
}
