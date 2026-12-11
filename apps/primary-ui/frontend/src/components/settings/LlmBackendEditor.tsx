import { useEffect, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FlaskConical,
  KeyRound,
  LoaderCircle,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { Controller, useForm, type ResolverResult } from "react-hook-form";
import { Link } from "react-router-dom";

import { Badge, Button, Field, Input, Select, Switch, Textarea, cn } from "@design-system/ui";

import {
  ADI_HARNESS,
  BACKEND_SETUP_PRESETS,
  CONTEXT_PRESETS,
  CREDENTIAL_FIELDS,
  CUSTOM_MODEL_SENTINEL,
  HOLD_SCOPES,
  LIMIT_CLASSES,
  PROVIDER_KEY_DEFAULTS,
  RESUME_POLICIES,
  STANDARD_API_RULES,
  STANDARD_CLAUDE_RULES,
  applyBackendPreset,
  cliModelSelectOptions,
  cloneDraft,
  defaultRule,
  draftOf,
  draftProblem,
  emptyDraft,
  fallbackFormSpec,
  fieldsFor,
  formatTokens,
  llmBackendHref,
  llmBackendModelsKey,
  loadLlmBackendModels,
  modelSuggestionsFor,
  moveMember,
  saveBody,
  sharedCredentialBackends,
  softwareCategoryForRuntime,
  softwareInstallChoices,
  type AgentFormField,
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
  newSoftwareHref,
  readCachedSoftware,
  softwareHref,
  softwareKey,
} from "../../lib/software";

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <fieldset className="min-w-0 space-y-4">
      <div>
        <legend className="text-sm font-medium">{title}</legend>
        {hint && <p className="text-muted-foreground mt-1 text-xs leading-relaxed">{hint}</p>}
      </div>
      {children}
    </fieldset>
  );
}

function Disclosure({
  title,
  summary,
  hint,
  icon,
  defaultOpen = false,
  slot,
  children,
}: {
  title: string;
  summary?: ReactNode;
  hint?: ReactNode;
  icon?: ReactNode;
  defaultOpen?: boolean;
  slot?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div data-slot={slot} className="rounded-lg border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
        className="hover:bg-accent/50 focus-visible:ring-ring flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-4 py-3 text-left transition-colors outline-none focus-visible:ring-2"
      >
        <span className="flex min-w-0 shrink-0 items-center gap-2">
          {open ? (
            <ChevronDown className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          )}
          {icon}
          <span className="text-sm font-medium">{title}</span>
        </span>
        {summary && (
          <span className="text-muted-foreground min-w-0 truncate text-right text-xs">
            {summary}
          </span>
        )}
      </button>
      {open && (
        <div className="space-y-5 border-t px-4 py-4">
          {hint && <p className="text-muted-foreground text-xs leading-relaxed">{hint}</p>}
          {children}
        </div>
      )}
    </div>
  );
}

function SchemaControl({
  field,
  value,
  onChange,
  slotPrefix,
}: {
  field: AgentFormField;
  value: string;
  onChange: (next: string) => void;
  slotPrefix: string;
}) {
  const wide = field.wide || field.type === "textarea";
  const className = wide ? "sm:col-span-2" : undefined;

  if (field.type === "checkbox") {
    const checked = value === "true";
    return (
      <div data-slot={`${slotPrefix}-${field.name}`} className="flex min-w-0 flex-col gap-1.5">
        <span className="text-sm leading-none font-medium">{field.label}</span>
        <div className="flex min-h-8 items-center gap-2.5">
          <Switch
            aria-label={field.label}
            checked={checked}
            onCheckedChange={(next) => onChange(next ? "true" : "")}
          />
          <span className="text-sm">{checked ? "On" : "Off"}</span>
        </div>
        {field.hint && (
          <p className="text-muted-foreground text-xs leading-relaxed">{field.hint}</p>
        )}
      </div>
    );
  }

  if (field.type === "select") {
    const options = field.options ?? [];
    const withCurrent =
      value && !options.some((opt) => opt.value === value)
        ? [...options, { value, label: value }]
        : options;
    return (
      <Field label={field.label} hint={field.hint || undefined} className={className}>
        {(controlProps) => (
          <Select
            {...controlProps}
            name={`${slotPrefix}_${field.name}`}
            data-field={field.name}
            options={withCurrent}
            value={value}
            onValueChange={onChange}
          />
        )}
      </Field>
    );
  }

  if (field.type === "textarea") {
    return (
      <Field label={field.label} hint={field.hint || undefined} className={className}>
        {(controlProps) => (
          <Textarea
            {...controlProps}
            mono={field.mono}
            name={`${slotPrefix}_${field.name}`}
            data-field={field.name}
            rows={3}
            placeholder={field.placeholder || undefined}
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
        )}
      </Field>
    );
  }

  return (
    <Field label={field.label} hint={field.hint || undefined} className={className}>
      {(controlProps) => (
        <Input
          {...controlProps}
          mono={field.mono || field.numeric || field.type === "number"}
          name={`${slotPrefix}_${field.name}`}
          data-field={field.name}
          inputMode={field.numeric || field.type === "number" ? "decimal" : "text"}
          autoComplete="off"
          spellCheck={false}
          placeholder={field.placeholder || undefined}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

function TestVerdictBanner({ result }: { result: TestResult }) {
  const variant =
    result.verdict === "ok"
      ? "success"
      : result.verdict === "rate_limited"
        ? "warning"
        : "destructive";
  const label =
    result.verdict === "ok"
      ? "Working"
      : result.verdict === "rate_limited"
        ? "Rate limited"
        : "Failed";
  return (
    <div
      role="status"
      data-slot="llm-backend-test-result"
      data-verdict={result.verdict}
      className="bg-muted/40 flex flex-wrap items-start gap-3 rounded-lg border px-3.5 py-3 text-sm"
    >
      <Badge variant={variant}>{label}</Badge>
      <span className="min-w-0 flex-1 leading-relaxed break-words">
        {result.message || (result.verdict === "ok" ? "Backend answered." : "Request failed.")}
      </span>
      <span className="text-muted-foreground shrink-0 font-mono text-xs tabular-nums">
        {result.elapsed_ms} ms
      </span>
    </div>
  );
}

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
  const [showKey, setShowKey] = useState(false);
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
  const globalSecrets = (secretsQuery.data?.secrets ?? []).filter((item) => !item.project);
  const apiKeyEnv = draft.apiKeyEnv.trim();
  const hasStoredSecret = !!apiKeyEnv && globalSecrets.some((item) => item.name === apiKeyEnv);
  const keyLikeSecrets = globalSecrets
    .filter((item) => /(?:KEY|TOKEN|SECRET)$/i.test(item.name))
    .map((item) => item.name)
    .slice(0, 6);

  const runtime = draft.runtime.trim();
  const provider = draft.provider.trim();
  const softwareCategory = softwareCategoryForRuntime(runtime);
  const softwareChoices = softwareCategory
    ? softwareInstallChoices(softwareQuery.data, softwareCategory.slug, draft.software)
    : null;

  // Query the installed SDK/CLI (Claude Code, Codex, Antigravity) for live available models.
  const modelsQueryKey = llmBackendModelsKey(
    source,
    runtime,
    draft.software.trim(),
    draft.settings.trim(),
  );
  const modelsQuery = useQuery({
    queryKey: modelsQueryKey,
    queryFn: loadLlmBackendModels(source, {
      runtime,
      software: draft.software.trim(),
      settings: draft.settings.trim(),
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
  // - On `harness:adi`, `provider` (and `base_url` for local Ollama) stay up front; `api_key_env`
  //   and endpoint `base_url` overrides live in Advanced (the API key helper card still surfaces
  //   the active `api_key_env` right below Provider).
  // - On CLI runtimes (Claude Code SDK, Antigravity, Codex, Claude CLI), the Installed Software
  //   select + Model stay up front; `settings` file override lives cleanly in Advanced settings.
  const primaryCredentialFields = credentialFields.filter(
    (field) =>
      field.name === "provider" ||
      (field.name === "base_url" && Boolean(PROVIDER_KEY_DEFAULTS[provider]?.primaryBaseUrl)),
  );
  const advancedCredentialFields = credentialFields.filter(
    (field) => !primaryCredentialFields.some((primary) => primary.name === field.name),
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
    (name) => !credentialFields.some((field) => field.name === name),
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

  const selectedPreset = BACKEND_SETUP_PRESETS.find((item) => item.id === activePreset);
  const providerDefaults = provider ? PROVIDER_KEY_DEFAULTS[provider] : undefined;

  function pickPreset(preset: BackendSetupPreset) {
    const next = applyBackendPreset(getValues(), preset, existingIds, autoIdentity);
    reset(next);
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
        refresh: true,
      })({ signal: controller.signal });
      queryClient.setQueryData(modelsQueryKey, fresh);
    } catch {
      // Non-fatal: keep existing options.
    } finally {
      setRefreshingModels(false);
    }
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
      setValue("apiKeyEnv", nextValue, { shouldDirty: true });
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
      setValue("apiKeyEnv", nextDefaults.env, { shouldDirty: true });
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
      setSecretFeedback({ tone: "err", text: "Paste the API key first." });
      return;
    }
    setSavingSecret(true);
    setSecretFeedback(null);
    try {
      const fresh = await settingsRequest<SecretsState>(source, "/secrets/set", {
        name: envName,
        project: null,
        value: keyValue,
        description: `API key for ${getValues("label").trim() || getValues("id").trim() || "LLM backend"}`,
      });
      await queryClient.cancelQueries({ queryKey: secretsKey(source) });
      queryClient.setQueryData(secretsKey(source), fresh);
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

  const subscriptionPresets = BACKEND_SETUP_PRESETS.filter(
    (item) => item.category === "subscription",
  );
  const apiPresets = BACKEND_SETUP_PRESETS.filter((item) => item.category === "api");

  return (
    <form
      data-slot="llm-backend-form"
      aria-busy={busy || testing}
      noValidate
      className="space-y-8"
      onSubmit={handleSubmit(async (values) => {
        const inlineSecret =
          values.inlineApiKey && values.apiKeyEnv.trim()
            ? { name: values.apiKeyEnv.trim(), value: values.inlineApiKey }
            : undefined;
        await onSave(saveBody(values, spec, backend?.id), inlineSecret);
      })}
    >
      {/* Guided quick-start presets for setting up a new single backend */}
      {!backend && (
        <Section
          title="Quick setup"
          hint="Choose a provider or CLI to prefill the runtime, model, context window and failover rules. Everything stays editable below."
        >
          <div data-slot="llm-backend-presets" className="space-y-3">
            <div>
              <p className="text-muted-foreground mb-1.5 text-xs">Subscriptions & local CLIs</p>
              <div className="flex flex-wrap gap-1.5">
                {subscriptionPresets.map((preset) => (
                  <Button
                    key={preset.id}
                    type="button"
                    variant="outline"
                    size="sm"
                    data-preset={preset.id}
                    title={preset.blurb}
                    aria-pressed={activePreset === preset.id}
                    className={cn(
                      activePreset === preset.id &&
                        "bg-accent text-accent-foreground border-foreground/30",
                    )}
                    onClick={() => pickPreset(preset)}
                  >
                    {preset.label}
                  </Button>
                ))}
              </div>
            </div>
            <div>
              <p className="text-muted-foreground mb-1.5 text-xs">Direct APIs & local models</p>
              <div className="flex flex-wrap gap-1.5">
                {apiPresets.map((preset) => (
                  <Button
                    key={preset.id}
                    type="button"
                    variant="outline"
                    size="sm"
                    data-preset={preset.id}
                    title={preset.blurb}
                    aria-pressed={activePreset === preset.id}
                    className={cn(
                      activePreset === preset.id &&
                        "bg-accent text-accent-foreground border-foreground/30",
                    )}
                    onClick={() => pickPreset(preset)}
                  >
                    {preset.label}
                  </Button>
                ))}
              </div>
            </div>
            {selectedPreset && (
              <p
                data-slot="llm-backend-preset-blurb"
                className="text-muted-foreground text-xs leading-relaxed"
              >
                {selectedPreset.blurb}
              </p>
            )}
          </div>
        </Section>
      )}

      {/* Core easy setup */}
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
              backend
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
                  onChange: () => setAutoIdentity(false),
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
                  onChange: () => setAutoIdentity(false),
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
                      onValueChange={handleRuntimeChange}
                      onBlur={field.onBlur}
                    />
                  )}
                />
              )}
            </Field>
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
                  ) : softwareQuery.isPending ? (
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
              onChange={(next) => handleCredentialChange(field.name as CredentialFieldName, next)}
              slotPrefix="cred"
            />
          ))}

          {/* Model: live SDK select (with custom fallback) for CLI runtimes, free-text + chips for APIs */}
          {runtime &&
            (softwareCategory ? (
              (() => {
                const cliModelChoices = cliModelSelectOptions(
                  modelsQuery.data?.models,
                  modelSuggestions,
                  draft.model,
                );
                const showCustomInput = forceCustomModel || cliModelChoices.isCustom;
                const selectValue = showCustomInput
                  ? CUSTOM_MODEL_SENTINEL
                  : draft.model.trim() || cliModelChoices.options[0]?.value || "";
                const liveCount = modelsQuery.data?.models.length ?? 0;
                const fromSdk = modelsQuery.data?.source === "sdk" && liveCount > 0;
                const loadingModels = modelsQuery.isFetching || refreshingModels;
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
                          onClick={() => void refreshLiveModels()}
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
                            setAutoModel(false);
                            onClearTest();
                            if (next === CUSTOM_MODEL_SENTINEL) {
                              setForceCustomModel(true);
                              return;
                            }
                            setForceCustomModel(false);
                            setValue("model", next, { shouldDirty: true });
                          }}
                        />
                        {showCustomInput && (
                          <Input
                            mono
                            aria-label="Custom model"
                            autoComplete="off"
                            spellCheck={false}
                            placeholder={runtimeMeta?.model_placeholder || "model alias"}
                            {...register("model", {
                              onChange: () => {
                                setAutoModel(false);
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
                      placeholder={runtimeMeta?.model_placeholder || "model alias"}
                      {...register("model", {
                        onChange: () => {
                          setAutoModel(false);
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
                                setAutoModel(false);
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

        {/* Inline Secrets status & quick API key storage for API-key runtimes */}
        {runtime === ADI_HARNESS && !providerDefaults?.keyless && (
          <div
            data-slot="llm-secret-helper"
            className="bg-muted/30 space-y-3 rounded-lg border px-4 py-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <KeyRound className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
                <span className="font-medium">API key secret</span>
                {apiKeyEnv ? (
                  hasStoredSecret ? (
                    <Badge variant="success" data-slot="llm-secret-status">
                      {apiKeyEnv} stored in Secrets
                    </Badge>
                  ) : (
                    <Badge variant="warning" data-slot="llm-secret-status">
                      {apiKeyEnv} not in Secrets yet
                    </Badge>
                  )
                ) : (
                  <span className="text-muted-foreground text-xs">
                    Pick a provider above, or set a custom API key variable in Advanced settings.
                  </span>
                )}
              </div>
              <Link
                to="/settings/secrets"
                className="text-muted-foreground hover:text-foreground text-xs underline underline-offset-4"
              >
                Manage Secrets
              </Link>
            </div>

            {!apiKeyEnv && keyLikeSecrets.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground text-xs">Existing keys:</span>
                {keyLikeSecrets.map((name) => (
                  <button
                    key={name}
                    type="button"
                    className="bg-background hover:bg-accent rounded-md border px-2 py-0.5 font-mono text-xs transition-colors"
                    onClick={() => handleCredentialChange("api_key_env", name)}
                  >
                    {name}
                  </button>
                ))}
              </div>
            )}

            {apiKeyEnv && !hasStoredSecret && (
              <div className="space-y-2">
                <p className="text-muted-foreground text-xs leading-relaxed">
                  Paste the key here to store it encrypted as{" "}
                  <code className="font-mono">{apiKeyEnv}</code> in Global Secrets (it is never
                  written into the backend file).
                  {providerDefaults?.hint ? ` ${providerDefaults.hint}` : ""}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-52 flex-1">
                    <Input
                      mono
                      type={showKey ? "text" : "password"}
                      aria-label={`API key value for ${apiKeyEnv}`}
                      autoComplete="off"
                      spellCheck={false}
                      data-1p-ignore=""
                      data-lpignore="true"
                      placeholder={providerDefaults?.placeholder || "Paste API key…"}
                      {...register("inlineApiKey")}
                    />
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={showKey ? "Hide API key" : "Show API key"}
                    aria-pressed={showKey}
                    onClick={() => setShowKey((current) => !current)}
                  >
                    {showKey ? (
                      <EyeOff className="size-4" aria-hidden="true" />
                    ) : (
                      <Eye className="size-4" aria-hidden="true" />
                    )}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-slot="llm-save-secret-now"
                    disabled={savingSecret || !draft.inlineApiKey}
                    disabledReason={
                      savingSecret ? "Storing secret…" : "Paste an API key to store it in Secrets."
                    }
                    onClick={() => void saveInlineSecretNow()}
                  >
                    {savingSecret && (
                      <LoaderCircle
                        className="size-3.5 motion-safe:animate-spin"
                        aria-hidden="true"
                      />
                    )}
                    Save to Secrets
                  </Button>
                </div>
              </div>
            )}

            {secretFeedback && (
              <p
                role={secretFeedback.tone === "err" ? "alert" : "status"}
                className={cn(
                  "text-xs",
                  secretFeedback.tone === "err" ? "text-destructive" : "text-muted-foreground",
                )}
              >
                {secretFeedback.text}
              </p>
            )}
          </div>
        )}

        {runtime && softwareCategory && !draft.settings.trim() && (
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
                <code className="font-mono">{item.id}</code>
              </span>
            ))}
            {sharedWith.length > 4 ? ` and ${sharedWith.length - 4} more` : ""} — a login-wide hold
            pauses all of them together.
          </p>
        )}
      </Section>

      {/* Collapsible Advanced settings (closed by default so setup stays effortless) */}
      {runtime && (
        <Disclosure
          slot="llm-advanced-section"
          title="Advanced settings"
          icon={
            <SlidersHorizontal
              className="text-muted-foreground size-3.5 shrink-0"
              aria-hidden="true"
            />
          }
          summary={advancedSummary}
          hint="Optional runtime mode, login overrides, context window, model dials, failover rules and recovery probe."
          defaultOpen={false}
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
                      onValueChange={handleRuntimeChange}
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
                onChange={(next) => handleCredentialChange(field.name as CredentialFieldName, next)}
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
            <Disclosure
              slot="llm-rules-section"
              title="Failover & limit rules"
              summary={
                draft.rules.length > 0
                  ? `${draft.rules.length} ${draft.rules.length === 1 ? "rule" : "rules"}`
                  : "None (stops & asks on error)"
              }
              hint="Rules match error text from a failed turn, first match winning. Only quota and rate move a conversation down an agent's fallback list automatically."
              defaultOpen={false}
            >
              {draft.rules.length === 0 ? (
                <p className="text-muted-foreground text-xs leading-relaxed">
                  No rules yet — every error reads as <code className="font-mono">unknown</code>,
                  which stops and asks instead of switching automatically.
                </p>
              ) : (
                <div className="space-y-3">
                  {draft.rules.map((rule, index) => (
                    <div
                      key={index}
                      data-slot="llm-rule-row"
                      className="bg-muted/25 space-y-3 rounded-lg border p-3"
                    >
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1">
                          <Field label="Matches (regex)">
                            {(controlProps) => (
                              <Input
                                {...controlProps}
                                mono
                                size="sm"
                                autoComplete="off"
                                spellCheck={false}
                                placeholder="(?i)usage limit reached|rate.?limit"
                                value={rule.match}
                                onChange={(event) => {
                                  const next = [...getValues("rules")];
                                  next[index] = { ...next[index], match: event.target.value };
                                  setValue("rules", next, { shouldDirty: true });
                                }}
                              />
                            )}
                          </Field>
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="mt-5 shrink-0"
                          aria-label={`Remove rule ${index + 1}`}
                          onClick={() =>
                            setValue(
                              "rules",
                              getValues("rules").filter((_, idx) => idx !== index),
                              { shouldDirty: true },
                            )
                          }
                        >
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                        <Field label="Means">
                          {(controlProps) => (
                            <Select
                              {...controlProps}
                              size="sm"
                              options={LIMIT_CLASSES.map((item) => ({
                                value: item.value,
                                label: item.label,
                              }))}
                              value={rule.class}
                              onValueChange={(nextVal) => {
                                const next = [...getValues("rules")];
                                next[index] = { ...next[index], class: nextVal };
                                setValue("rules", next, { shouldDirty: true });
                              }}
                            />
                          )}
                        </Field>
                        <Field label="Holds">
                          {(controlProps) => (
                            <Select
                              {...controlProps}
                              size="sm"
                              options={HOLD_SCOPES.map((item) => ({
                                value: item.value,
                                label: item.label,
                              }))}
                              value={rule.scope}
                              onValueChange={(nextVal) => {
                                const next = [...getValues("rules")];
                                next[index] = { ...next[index], scope: nextVal };
                                setValue("rules", next, { shouldDirty: true });
                              }}
                            />
                          )}
                        </Field>
                        <Field label="Waits">
                          {(controlProps) => (
                            <Select
                              {...controlProps}
                              size="sm"
                              options={RESUME_POLICIES.map((item) => ({
                                value: item.value,
                                label: item.label,
                              }))}
                              value={rule.resume}
                              onValueChange={(nextVal) => {
                                const next = [...getValues("rules")];
                                next[index] = { ...next[index], resume: nextVal };
                                setValue("rules", next, { shouldDirty: true });
                              }}
                            />
                          )}
                        </Field>
                        <Field label="Fallback wait">
                          {(controlProps) => (
                            <Input
                              {...controlProps}
                              mono
                              size="sm"
                              autoComplete="off"
                              spellCheck={false}
                              placeholder="4h"
                              value={rule.fixed ?? ""}
                              onChange={(event) => {
                                const next = [...getValues("rules")];
                                next[index] = {
                                  ...next[index],
                                  fixed: event.target.value || null,
                                };
                                setValue("rules", next, { shouldDirty: true });
                              }}
                            />
                          )}
                        </Field>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-slot="llm-rule-add"
                  onClick={() =>
                    setValue("rules", [...getValues("rules"), defaultRule()], {
                      shouldDirty: true,
                    })
                  }
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  Add rule
                </Button>
                {draft.rules.length === 0 && (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-slot="llm-rules-preset-api"
                      onClick={() =>
                        setValue(
                          "rules",
                          STANDARD_API_RULES.map((rule) => ({ ...rule })),
                          { shouldDirty: true },
                        )
                      }
                    >
                      <Sparkles className="size-3.5" aria-hidden="true" />
                      Standard API rules
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      data-slot="llm-rules-preset-claude"
                      onClick={() =>
                        setValue(
                          "rules",
                          STANDARD_CLAUDE_RULES.map((rule) => ({ ...rule })),
                          { shouldDirty: true },
                        )
                      }
                    >
                      <Sparkles className="size-3.5" aria-hidden="true" />
                      Standard Claude rules
                    </Button>
                  </>
                )}
              </div>
            </Disclosure>

            {/* Recovery probe */}
            <Disclosure
              slot="llm-probe-section"
              title="Recovery probe"
              summary={draft.probeOn ? "Enabled" : "Off"}
              hint="When a hold's timer expires, the background prober sends one tiny request to verify the backend is back before chats switch to it."
              defaultOpen={draft.probeOn}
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
      )}

      {testResult && !testing && <TestVerdictBanner result={testResult} />}

      {/* Form footer */}
      <div className="flex flex-wrap items-center gap-3 border-t pt-5">
        <Button
          type="submit"
          data-slot="llm-backend-save"
          disabled={busy || !changed}
          disabledReason={busy ? "Saving backend…" : "There are no changes to save."}
        >
          {busy && <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />}
          {busy ? "Saving…" : backend ? "Save changes" : "Create backend"}
        </Button>
        <Button
          type="button"
          variant="outline"
          data-slot="llm-backend-test"
          title="Sends a real request through this backend using your credentials."
          disabled={!canTest}
          disabledReason={testDisabledReason}
          onClick={() => void runConnectionTest()}
        >
          {testing ? (
            <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
          ) : (
            <FlaskConical className="size-3.5" aria-hidden="true" />
          )}
          {testing ? "Testing…" : "Test connection"}
        </Button>
        <Button asChild variant="ghost">
          <Link to={llmBackendHref()}>{backend && !changed ? "Back to backends" : "Cancel"}</Link>
        </Button>
        {(problem ?? error) && (
          <p
            role="alert"
            data-slot="llm-backend-form-error"
            className="text-destructive min-w-0 basis-full text-sm sm:basis-auto"
          >
            {problem ?? error}
          </p>
        )}
      </div>
    </form>
  );
}

/**
 * Dedicated create / edit form for a fallback group: an ordered list of other backends tried
 * best-first. Keeps group configuration completely separate from single-backend setup.
 */
export function LlmGroupEditor({
  backends,
  group,
  cloneFrom,
  busy,
  error,
  onSave,
}: {
  backends: LlmBackend[];
  /** The group being edited; absent when creating a new one. */
  group?: LlmBackend;
  /** Optional existing group to duplicate. */
  cloneFrom?: LlmBackend;
  busy: boolean;
  error: string | null;
  onSave: (body: SaveLlmBackend) => Promise<boolean>;
}) {
  const existingIds = backends.map((item) => item.id);
  const [defaultValues] = useState<LlmBackendDraft>(() => {
    if (group) return draftOf(group);
    if (cloneFrom) return cloneDraft(cloneFrom, existingIds);
    return { ...emptyDraft, kind: "group" };
  });
  const [memberPick, setMemberPick] = useState("");

  const {
    register,
    handleSubmit,
    watch,
    setValue,
    clearErrors,
    formState: { errors },
  } = useForm<LlmBackendDraft>({
    defaultValues,
    mode: "onSubmit",
    reValidateMode: "onSubmit",
    resolver: (values): ResolverResult<LlmBackendDraft> => {
      const found = draftProblem(values, null, {
        editingId: group?.id,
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

  useEffect(() => {
    const subscription = watch(() => {
      clearErrors("root");
    });
    return () => subscription.unsubscribe();
  }, [watch, clearErrors]);

  const availableMembers = backends.filter(
    (item) => item.id !== draft.id.trim() && !draft.members.includes(item.id),
  );
  const selectedMember = availableMembers.some((item) => item.id === memberPick)
    ? memberPick
    : (availableMembers[0]?.id ?? "");

  const currentBody = saveBody(draft, null, group?.id);
  const initialBody = group ? saveBody(draftOf(group), null, group.id) : null;
  const changed = !group || JSON.stringify(currentBody) !== JSON.stringify(initialBody);

  return (
    <form
      data-slot="llm-backend-form"
      data-kind="group"
      aria-busy={busy}
      noValidate
      className="space-y-8"
      onSubmit={handleSubmit(async (values) => {
        await onSave(saveBody(values, null, group?.id));
      })}
    >
      <Section title="Identity">
        <div className="grid gap-x-5 gap-y-5 sm:grid-cols-2">
          <Field
            label="Name"
            hint={
              group
                ? "Filename in llm/backends/. Renaming re-points every agent and group that lists it."
                : "Short identifier agents list it by (letters, digits, '.', '-' or '_')."
            }
          >
            {(controlProps) => (
              <Input
                {...controlProps}
                mono
                required
                autoComplete="off"
                spellCheck={false}
                placeholder="coding-chain"
                {...register("id")}
              />
            )}
          </Field>
          <Field label="Display label" hint="Optional human-friendly name shown in lists.">
            {(controlProps) => (
              <Input
                {...controlProps}
                autoComplete="off"
                placeholder="Coding failover"
                {...register("label")}
              />
            )}
          </Field>
        </div>
      </Section>

      <Section
        title="Members"
        hint="Tried in order, best first — the same order an agent's own list uses. A member may itself be a group, as long as it does not loop back here."
      >
        {draft.members.length > 0 ? (
          <ol data-slot="llm-group-members" className="divide-y rounded-lg border">
            {draft.members.map((memberId, index) => {
              const known = backends.find((item) => item.id === memberId);
              const first = index === 0;
              const last = index === draft.members.length - 1;
              return (
                <li
                  key={`${memberId}-${index}`}
                  data-member={memberId}
                  className="flex items-center gap-3 px-3.5 py-2.5 text-sm"
                >
                  <span className="text-muted-foreground w-5 shrink-0 font-mono text-xs tabular-nums">
                    {index + 1}.
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className="font-mono font-medium">{memberId}</span>
                    {known ? (
                      <span className="text-muted-foreground ml-2 text-xs">
                        {known.kind === "group"
                          ? `group of ${known.members?.length ?? 0}`
                          : [known.runtime, known.model].filter(Boolean).join(" · ")}
                      </span>
                    ) : (
                      <Badge variant="warning" className="ml-2">
                        Not found — skipped
                      </Badge>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Move ${memberId} up`}
                      disabled={first}
                      disabledReason="Already first in the group."
                      onClick={() =>
                        setValue("members", moveMember(draft.members, index, index - 1), {
                          shouldDirty: true,
                        })
                      }
                    >
                      <ArrowUp className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Move ${memberId} down`}
                      disabled={last}
                      disabledReason="Already last in the group."
                      onClick={() =>
                        setValue("members", moveMember(draft.members, index, index + 1), {
                          shouldDirty: true,
                        })
                      }
                    >
                      <ArrowDown className="size-3.5" aria-hidden="true" />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${memberId}`}
                      onClick={() =>
                        setValue(
                          "members",
                          draft.members.filter((_, idx) => idx !== index),
                          { shouldDirty: true },
                        )
                      }
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
        ) : (
          <p
            data-slot="llm-group-empty"
            className="text-muted-foreground rounded-lg border border-dashed px-4 py-6 text-center text-sm"
          >
            No members yet — add at least one backend below.
          </p>
        )}

        {availableMembers.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-52 flex-1 sm:max-w-sm">
              <Select
                aria-label="Member backend to add"
                options={availableMembers.map((item) => ({
                  value: item.id,
                  label: item.label ? `${item.id} — ${item.label}` : item.id,
                }))}
                value={selectedMember}
                onValueChange={setMemberPick}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-slot="llm-group-add"
              onClick={() => {
                if (!selectedMember || draft.members.includes(selectedMember)) return;
                setValue("members", [...draft.members, selectedMember], { shouldDirty: true });
              }}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              Add member
            </Button>
          </div>
        ) : (
          <p className="text-muted-foreground text-xs">
            {backends.length === 0
              ? "Add an LLM backend first, then combine them into a fallback group."
              : "Every other registered backend is already in this group."}
          </p>
        )}
      </Section>

      <div className="flex flex-wrap items-center gap-3 border-t pt-5">
        <Button
          type="submit"
          data-slot="llm-backend-save"
          disabled={busy || !changed}
          disabledReason={busy ? "Saving group…" : "There are no changes to save."}
        >
          {busy && <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />}
          {busy ? "Saving…" : group ? "Save changes" : "Create group"}
        </Button>
        <Button asChild variant="ghost">
          <Link to={llmBackendHref()}>{group && !changed ? "Back to backends" : "Cancel"}</Link>
        </Button>
        {(problem ?? error) && (
          <p
            role="alert"
            data-slot="llm-backend-form-error"
            className="text-destructive min-w-0 basis-full text-sm sm:basis-auto"
          >
            {problem ?? error}
          </p>
        )}
      </div>
    </form>
  );
}
