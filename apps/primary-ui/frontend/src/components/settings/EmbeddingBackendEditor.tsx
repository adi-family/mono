import { useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  LoaderCircle,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Button, Field, Input, Select, cn } from "@design-system/ui";

import {
  EMBEDDING_RUNTIMES,
  cloneDraft,
  compatibleFallbacks,
  displayName,
  draftForRuntime,
  draftOf,
  draftProblem,
  effectiveModelAndDimensions,
  embeddingBackendHref,
  emptyDraft,
  isFixedModelRuntime,
  runtimeMeta,
  saveBody,
  type EmbeddingBackend,
  type EmbeddingBackendDraft,
  type EmbeddingRuntime,
  type EmbeddingTestResult,
  type SaveEmbeddingBackend,
} from "../../lib/embedding-backends";
import { loadSecrets, secretNameProblem, secretsKey, type SecretsState } from "../../lib/secrets";
import { settingsRequest } from "../../lib/settings-api";
import { SecretSelectField, type SecretFieldFeedback } from "./SecretSelectField";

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

function TestVerdictBanner({ result }: { result: EmbeddingTestResult }) {
  const ok = result.verdict === "ok";
  return (
    <div
      role="status"
      data-slot="embedding-backend-test-result"
      data-verdict={result.verdict}
      className="bg-muted/40 flex flex-wrap items-start gap-3 rounded-lg border px-3.5 py-3 text-sm"
    >
      <Badge variant={ok ? "success" : "destructive"}>{ok ? "Working" : "Failed"}</Badge>
      <span className="min-w-0 flex-1 leading-relaxed break-words">
        {result.message || (ok ? "Embedded test string." : "Embedding test failed.")}
      </span>
      <span className="text-muted-foreground flex shrink-0 items-center gap-2 font-mono text-xs tabular-nums">
        {result.dimensions ? <span>{result.dimensions}d</span> : null}
        <span>{result.elapsed_ms} ms</span>
      </span>
    </div>
  );
}

export function EmbeddingBackendEditor({
  source,
  backends,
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
  backends: EmbeddingBackend[];
  backend?: EmbeddingBackend;
  cloneFrom?: EmbeddingBackend;
  busy: boolean;
  testing: boolean;
  error: string | null;
  testResult: EmbeddingTestResult | null;
  onSave: (
    body: SaveEmbeddingBackend,
    inlineSecret?: { name: string; value: string },
  ) => Promise<boolean>;
  onTest: (draft: SaveEmbeddingBackend) => Promise<void>;
  onClearTest: () => void;
}) {
  const existingIds = useMemo(() => backends.map((item) => item.id), [backends]);
  const queryClient = useQueryClient();

  const [draft, setDraft] = useState<EmbeddingBackendDraft>(() => {
    if (backend) return draftOf(backend);
    if (cloneFrom) return cloneDraft(cloneFrom, existingIds);
    return emptyDraft;
  });
  const [touchedId, setTouchedId] = useState(Boolean(backend || cloneFrom));
  const [touchedLabel, setTouchedLabel] = useState(Boolean(backend || cloneFrom));
  const [validationError, setValidationError] = useState<string | null>(null);
  const [inlineSecretValue, setInlineSecretValue] = useState("");
  const [savingSecret, setSavingSecret] = useState(false);
  const [secretFeedback, setSecretFeedback] = useState<SecretFieldFeedback | null>(null);

  const secretsQuery = useQuery({
    queryKey: secretsKey(source),
    queryFn: loadSecrets(source),
    staleTime: 30_000,
    retry: false,
    enabled: draft.runtime === "openai",
  });
  const secrets = secretsQuery.data?.secrets ?? [];

  const meta = runtimeMeta(draft.runtime);
  const fixed = isFixedModelRuntime(draft.runtime);
  const effective = effectiveModelAndDimensions(draft);
  const fallbackCandidates = useMemo(
    () =>
      compatibleFallbacks(backends, draft.id, effective.model, effective.dimensions).filter(
        (candidate) => !draft.fallbacks.includes(candidate.id),
      ),
    [backends, draft.id, draft.fallbacks, effective.model, effective.dimensions],
  );

  function update(patch: Partial<EmbeddingBackendDraft>) {
    setDraft((current) => ({ ...current, ...patch }));
    setValidationError(null);
    if (testResult) onClearTest();
  }

  function pickRuntime(nextRuntime: EmbeddingRuntime) {
    if (!backend) {
      const next = draftForRuntime(nextRuntime, existingIds, {
        id: touchedId ? draft.id : "",
        label: touchedLabel ? draft.label : "",
      });
      setDraft(next);
    } else {
      const nextMeta = runtimeMeta(nextRuntime);
      const nextFixed = nextMeta?.fixedModel;
      setDraft((current) => ({
        ...current,
        runtime: nextRuntime,
        model: nextFixed ? nextFixed.model : current.model || (nextMeta?.modelPlaceholder ?? ""),
        dimensions: nextFixed
          ? String(nextFixed.dimensions)
          : current.dimensions || (nextMeta?.dimensionsPlaceholder ?? ""),
        base_url: nextFixed ? "" : current.base_url || (nextMeta?.defaultBaseUrl ?? ""),
        api_key_env:
          nextRuntime === "openai" ? current.api_key_env || (nextMeta?.defaultApiKeyEnv ?? "") : "",
      }));
    }
    setValidationError(null);
    setSecretFeedback(null);
    if (testResult) onClearTest();
  }

  async function saveInlineSecretNow() {
    const name = draft.api_key_env.trim();
    if (!name || !inlineSecretValue) return;
    const problem = secretNameProblem(name);
    if (problem) {
      setSecretFeedback({ tone: "err", text: problem });
      return;
    }
    setSavingSecret(true);
    setSecretFeedback(null);
    try {
      const fresh = await settingsRequest<SecretsState>(source, "/secrets/set", {
        name,
        project: null,
        value: inlineSecretValue,
        description: `API key for embedding backend ${draft.label.trim() || draft.id.trim() || "openai"}`,
      });
      await queryClient.cancelQueries({ queryKey: secretsKey(source) });
      queryClient.setQueryData(secretsKey(source), fresh);
      setInlineSecretValue("");
      setSecretFeedback({ tone: "ok", text: `Saved ${name} to Global Secrets.` });
    } catch (cause) {
      setSecretFeedback({
        tone: "err",
        text: cause instanceof Error ? cause.message : "Couldn’t save secret.",
      });
    } finally {
      setSavingSecret(false);
    }
  }

  function addFallback(id: string) {
    if (!id || draft.fallbacks.includes(id)) return;
    update({ fallbacks: [...draft.fallbacks, id] });
  }

  function removeFallback(id: string) {
    update({ fallbacks: draft.fallbacks.filter((item) => item !== id) });
  }

  function moveFallback(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= draft.fallbacks.length) return;
    const next = [...draft.fallbacks];
    const [moved] = next.splice(index, 1);
    next.splice(target, 0, moved);
    update({ fallbacks: next });
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const problem = draftProblem(draft, existingIds, backend?.id);
    if (problem) {
      setValidationError(problem);
      return;
    }
    const body = saveBody(draft);
    const keyName = body.api_key_env;
    const alreadyStored = keyName
      ? secrets.some((item) => !item.project && item.name === keyName)
      : false;
    const inlineSecret =
      body.runtime === "openai" && keyName && !alreadyStored && inlineSecretValue
        ? { name: keyName, value: inlineSecretValue }
        : undefined;
    const ok = await onSave(body, inlineSecret);
    if (ok) {
      setInlineSecretValue("");
    }
  }

  async function handleTest() {
    const problem = draftProblem(draft, existingIds, backend?.id, { allowBlankId: true });
    if (problem) {
      setValidationError(problem);
      return;
    }
    const body = saveBody(draft);
    if (!body.id) body.id = "test";
    await onTest(body);
  }

  const advancedCount =
    draft.fallbacks.length + (draft.doc_prefix ? 1 : 0) + (draft.query_prefix ? 1 : 0);
  const advancedSummary =
    advancedCount > 0
      ? [
          draft.fallbacks.length > 0
            ? `${draft.fallbacks.length} ${draft.fallbacks.length === 1 ? "fallback" : "fallbacks"}`
            : null,
          draft.doc_prefix || draft.query_prefix ? "prefixes set" : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : "Optional";

  return (
    <form
      data-slot="embedding-backend-form"
      className="space-y-8"
      noValidate
      onSubmit={(event) => void handleSubmit(event)}
    >
      {/* Runtime selector */}
      <Section
        title="Runtime"
        hint="Which of the four ways ADI can turn text into vectors. Changing the runtime updates the fields below."
      >
        <div
          data-slot="embedding-runtime-picker"
          className="grid gap-3 sm:grid-cols-2"
          role="radiogroup"
          aria-label="Embedding runtime"
        >
          {EMBEDDING_RUNTIMES.map((item) => {
            const selected = draft.runtime === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={selected}
                data-slot="embedding-runtime-option"
                data-runtime={item.id}
                onClick={() => pickRuntime(item.id)}
                className={cn(
                  "focus-visible:ring-ring flex cursor-pointer flex-col items-start rounded-lg border p-3.5 text-left transition-colors outline-none focus-visible:ring-2",
                  selected
                    ? "border-primary bg-primary/5"
                    : "hover:border-foreground/30 hover:bg-muted/40",
                )}
              >
                <span className="flex w-full items-center justify-between gap-2">
                  <span className="text-sm font-medium">{item.label}</span>
                  <code className="text-muted-foreground font-mono text-xs">{item.shortLabel}</code>
                </span>
                <span className="text-muted-foreground mt-1 text-xs leading-relaxed">
                  {item.description}
                </span>
              </button>
            );
          })}
        </div>
      </Section>

      {/* Identity */}
      <Section title="Identity">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Name"
            hint={
              backend
                ? "Filename stem in embeddings/backends/. Create a duplicate to use a different name."
                : "Used in consumer assignments and saved as embeddings/backends/<name>.toml."
            }
          >
            {(controlProps) => (
              <Input
                {...controlProps}
                mono
                name="id"
                autoComplete="off"
                spellCheck={false}
                placeholder="ollama"
                readOnly={Boolean(backend)}
                disabled={Boolean(backend)}
                value={draft.id}
                onChange={(event) => {
                  setTouchedId(true);
                  update({ id: event.target.value });
                }}
              />
            )}
          </Field>

          <Field label="Display name" hint="Optional friendly label shown in settings.">
            {(controlProps) => (
              <Input
                {...controlProps}
                name="label"
                autoComplete="off"
                placeholder={meta?.suggestedLabel ?? "Local Ollama"}
                value={draft.label}
                onChange={(event) => {
                  setTouchedLabel(true);
                  update({ label: event.target.value });
                }}
              />
            )}
          </Field>
        </div>
      </Section>

      {/* Runtime-specific configuration */}
      {draft.runtime && (
        <Section title="Model & connection">
          {fixed && meta?.fixedModel ? (
            <div
              data-slot="embedding-fixed-model-note"
              className="bg-muted/40 rounded-lg border px-4 py-3 text-sm"
            >
              <p className="font-medium">Fixed model & width</p>
              <p className="text-muted-foreground mt-1 text-xs leading-relaxed">
                This runtime always embeds with{" "}
                <code className="text-foreground font-mono">{meta.fixedModel.model}</code> at{" "}
                <span className="text-foreground font-mono tabular-nums">
                  {meta.fixedModel.dimensions}
                </span>{" "}
                dimensions — nothing else to configure here.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label={meta?.baseUrlLabel ?? "Base URL"}
                  hint={meta?.baseUrlHint}
                  className="sm:col-span-2"
                >
                  {(controlProps) => (
                    <Input
                      {...controlProps}
                      mono
                      name="base_url"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={meta?.defaultBaseUrl}
                      value={draft.base_url}
                      onChange={(event) => update({ base_url: event.target.value })}
                    />
                  )}
                </Field>

                <Field
                  label="Model"
                  hint="Every stored vector is recorded against this model name."
                >
                  {(controlProps) => (
                    <Input
                      {...controlProps}
                      mono
                      name="model"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={meta?.modelPlaceholder}
                      value={draft.model}
                      onChange={(event) => update({ model: event.target.value })}
                    />
                  )}
                </Field>

                <Field
                  label="Dimensions"
                  hint="The vector width this model produces (e.g. 768 or 1536)."
                >
                  {(controlProps) => (
                    <Input
                      {...controlProps}
                      mono
                      name="dimensions"
                      inputMode="numeric"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={meta?.dimensionsPlaceholder}
                      value={draft.dimensions}
                      onChange={(event) => update({ dimensions: event.target.value })}
                    />
                  )}
                </Field>
              </div>

              {draft.runtime === "openai" && (
                <SecretSelectField
                  label="API key secret"
                  fieldName="api_key_env"
                  inlineFieldName="inlineEmbeddingApiKey"
                  slotPrefix="embedding-secret"
                  saveButtonSlot="embedding-save-secret-now"
                  secrets={secrets}
                  value={draft.api_key_env}
                  onChange={(nextName) => {
                    setSecretFeedback(null);
                    update({ api_key_env: nextName });
                  }}
                  suggestedName="OPENAI_API_KEY"
                  emptyOptionLabel="No API key (unauthenticated endpoint)"
                  emptyOptionDescription="Leave blank if your OpenAI-compatible server does not require a bearer token."
                  valueLabel="API key"
                  inlineValue={inlineSecretValue}
                  onInlineValueChange={setInlineSecretValue}
                  valuePlaceholder="sk-…"
                  onSaveInlineSecret={saveInlineSecretNow}
                  savingSecret={savingSecret}
                  feedback={secretFeedback}
                />
              )}
            </div>
          )}
        </Section>
      )}

      {/* Fallbacks & prefixes */}
      <Disclosure
        slot="embedding-backend-advanced"
        title="Fallbacks & prefixes"
        summary={advancedSummary}
        icon={
          <SlidersHorizontal className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
        }
        defaultOpen={advancedCount > 0}
        hint="Fallbacks are tried in order if this backend fails to build or answer. Only backends declaring the same model and vector width are compatible."
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-sm font-medium">Fallback backends</span>
            {fallbackCandidates.length > 0 && (
              <div className="w-full sm:w-64">
                <Select
                  aria-label="Add fallback backend"
                  value=""
                  options={[
                    { value: "", label: "+ Add fallback…" },
                    ...fallbackCandidates.map((item) => ({
                      value: item.id,
                      label: `${displayName(item)} (${item.id})`,
                    })),
                  ]}
                  onValueChange={addFallback}
                />
              </div>
            )}
          </div>

          {draft.fallbacks.length > 0 ? (
            <ul data-slot="embedding-fallbacks-list" className="divide-y rounded-lg border">
              {draft.fallbacks.map((fallbackId, index) => {
                const target = backends.find((item) => item.id === fallbackId);
                return (
                  <li
                    key={fallbackId}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-mono text-xs font-medium">{fallbackId}</span>
                      {target && (
                        <span className="text-muted-foreground ml-2 text-xs">
                          {target.runtime} · {target.model} ({target.dimensions}d)
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Move ${fallbackId} up`}
                        disabled={index === 0}
                        disabledReason="Already first in fallback order."
                        onClick={() => moveFallback(index, -1)}
                      >
                        <ArrowUp className="size-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Move ${fallbackId} down`}
                        disabled={index === draft.fallbacks.length - 1}
                        disabledReason="Already last in fallback order."
                        onClick={() => moveFallback(index, 1)}
                      >
                        <ArrowDown className="size-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove ${fallbackId}`}
                        onClick={() => removeFallback(fallbackId)}
                      >
                        <X className="size-3.5" aria-hidden="true" />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-muted-foreground text-xs">
              {fallbackCandidates.length > 0
                ? "No fallbacks configured."
                : "No other backends with the same model and dimensions to fail over to."}
            </p>
          )}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Document prefix"
            hint="Prepended verbatim to every document embedded with this backend (e.g. search_document: )."
          >
            {(controlProps) => (
              <Input
                {...controlProps}
                mono
                name="doc_prefix"
                autoComplete="off"
                spellCheck={false}
                placeholder="search_document: "
                value={draft.doc_prefix}
                onChange={(event) => update({ doc_prefix: event.target.value })}
              />
            )}
          </Field>

          <Field
            label="Query prefix"
            hint="Prepended verbatim to every search query embedded with this backend (e.g. search_query: )."
          >
            {(controlProps) => (
              <Input
                {...controlProps}
                mono
                name="query_prefix"
                autoComplete="off"
                spellCheck={false}
                placeholder="search_query: "
                value={draft.query_prefix}
                onChange={(event) => update({ query_prefix: event.target.value })}
              />
            )}
          </Field>
        </div>
      </Disclosure>

      {(validationError || error) && (
        <p
          role="alert"
          data-slot="embedding-backend-form-error"
          className="text-destructive rounded-lg border p-3 text-sm"
        >
          {validationError || error}
        </p>
      )}

      {testResult && <TestVerdictBanner result={testResult} />}

      <div className="flex flex-wrap items-center gap-2 border-t pt-5">
        <Button
          type="submit"
          data-slot="embedding-backend-save"
          disabled={busy || !draft.runtime}
          disabledReason={busy ? "Saving…" : "Pick a runtime first."}
        >
          {busy && <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />}
          {backend ? "Save backend" : "Create backend"}
        </Button>

        <Button
          type="button"
          variant="outline"
          data-slot="embedding-backend-test"
          disabled={testing || busy || !draft.runtime}
          disabledReason={testing ? "Testing…" : "Pick a runtime first."}
          title="Embeds a short test string through this configuration."
          onClick={() => void handleTest()}
        >
          {testing ? (
            <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
          ) : (
            <FlaskConical className="size-4" aria-hidden="true" />
          )}
          {testing ? "Testing…" : "Test"}
        </Button>

        <Button asChild variant="ghost">
          <Link to={embeddingBackendHref()}>Cancel</Link>
        </Button>
      </div>
    </form>
  );
}
