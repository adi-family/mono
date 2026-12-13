import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronsUpDown,
  Code,
  LoaderCircle,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";

import { Badge, Button, Field, Input, Select, Switch, Textarea, cn } from "@design-system/ui";

import { AgentAvatarButton } from "../AgentAvatarPicker";
import {
  agentDraftOf,
  agentDraftProblem,
  agentHref,
  disconnectMcpOAuth,
  effectiveRuntime,
  emptyAgentDraft,
  fieldApplies,
  hasToolToken,
  loadMcpServers,
  loadSettingsKnowledge,
  loadSettingsProjects,
  loadTools,
  mcpServersKey,
  moveItem,
  projectLabel,
  runtimeFieldsFor,
  saveAgentBody,
  secretKey,
  settingsKnowledgeKey,
  settingsProjectsKey,
  sortKnowledgeForAgent,
  startMcpOAuth,
  sortSecretsForAgent,
  toggleToolToken,
  toolsKey,
  type AgentBackendRow,
  type AgentDraft,
  type AgentDto,
  type AgentFormField,
  type AgentFormSpec,
  type LlmBackend,
  type SaveAgent,
  type SecretRef,
} from "../../lib/agents";
import {
  CUSTOM_MODEL_SENTINEL,
  cliModelSelectOptions,
  formatTokens,
  isGroupBackend,
  llmBackendHref,
  llmBackendModelsKey,
  loadLlmBackendModels,
  modelSuggestionsFor,
  newLlmBackendHref,
  softwareCategoryForRuntime,
} from "../../lib/llm-backends";
import { loadSecrets, secretsKey } from "../../lib/secrets";
import { ComplexMultiSelect, type ComplexSelectItem } from "./ComplexMultiSelect";
import { LlmBackendPickerModal } from "./LlmBackendPicker";
import { SystemPromptField } from "./SystemPromptField";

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
      <legend className="text-sm font-medium">{title}</legend>
      {hint && <p className="text-muted-foreground -mt-2 text-xs leading-relaxed">{hint}</p>}
      {children}
    </fieldset>
  );
}

function Disclosure({
  title,
  summary,
  hint,
  defaultOpen = false,
  children,
}: {
  title: string;
  summary?: string;
  hint?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-lg border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40"
      >
        <span className="flex min-w-0 items-center gap-2">
          {open ? (
            <ChevronDown className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronRight className="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
          )}
          <span className="text-sm font-medium">{title}</span>
        </span>
        {summary && <span className="text-muted-foreground shrink-0 text-xs">{summary}</span>}
      </button>
      {open && (
        <div className="space-y-4 border-t px-4 py-4">
          {hint && <p className="text-muted-foreground text-xs leading-relaxed">{hint}</p>}
          {children}
        </div>
      )}
    </div>
  );
}

function SwitchRow({
  label,
  hint,
  checked,
  onCheckedChange,
  slot,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  slot?: string;
}) {
  return (
    <div
      data-slot={slot}
      className="flex items-start justify-between gap-4 rounded-lg border px-3.5 py-2.5"
    >
      <div className="min-w-0">
        <p className="text-sm font-medium">{label}</p>
        {hint && <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{hint}</p>}
      </div>
      <Switch checked={checked} onCheckedChange={onCheckedChange} aria-label={label} />
    </div>
  );
}

function SchemaFieldControl({
  field,
  value,
  onChange,
}: {
  field: AgentFormField;
  value: string;
  onChange: (value: string) => void;
}) {
  if (field.type === "checkbox") {
    return (
      <div className={field.wide ? "sm:col-span-2" : undefined}>
        <SwitchRow
          label={field.label}
          hint={field.hint}
          checked={value === "true"}
          onCheckedChange={(checked) => onChange(checked ? "true" : "")}
        />
      </div>
    );
  }

  if (field.type === "select") {
    const options = [
      ...(field.required ? [] : [{ value: "", label: field.placeholder || "Default" }]),
      ...(field.options ?? []).map((opt) => ({ value: opt.value, label: opt.label })),
    ];
    return (
      <Field
        label={field.label}
        hint={field.hint || undefined}
        className={field.wide ? "sm:col-span-2" : undefined}
      >
        {(control) => (
          <Select
            {...control}
            name={field.name}
            options={options}
            value={value}
            onValueChange={onChange}
          />
        )}
      </Field>
    );
  }

  if (field.type === "textarea") {
    return (
      <Field label={field.label} hint={field.hint || undefined} className="sm:col-span-2">
        {(control) => (
          <Textarea
            {...control}
            name={field.name}
            rows={4}
            className={field.mono ? "font-mono text-xs" : undefined}
            placeholder={field.placeholder || undefined}
            value={value}
            onChange={(event) => onChange(event.target.value)}
          />
        )}
      </Field>
    );
  }

  if (field.type === "tool_picker") {
    const options = field.options ?? [];
    return (
      <Field label={field.label} hint={field.hint || undefined} className="sm:col-span-2">
        {(control) => (
          <div className="space-y-2">
            {options.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {options.map((opt) => {
                  const active = hasToolToken(value, opt.value);
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChange(toggleToolToken(value, opt.value))}
                      className={cn(
                        "rounded-md border px-2 py-1 font-mono text-xs transition-colors",
                        active
                          ? "border-primary bg-primary/10 text-foreground font-medium"
                          : "border-border text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}
            <Input
              {...control}
              mono
              name={field.name}
              placeholder={field.placeholder || "e.g. Bash Read Edit"}
              value={value}
              onChange={(event) => onChange(event.target.value)}
            />
          </div>
        )}
      </Field>
    );
  }

  return (
    <Field
      label={field.label}
      hint={field.hint || undefined}
      className={field.wide ? "sm:col-span-2" : undefined}
    >
      {(control) => (
        <Input
          {...control}
          mono={field.mono}
          name={field.name}
          type={field.type === "number" || field.numeric ? "number" : "text"}
          placeholder={field.placeholder || undefined}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
    </Field>
  );
}

function BackendChainRow({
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

export function AgentEditor({
  source,
  spec,
  agent,
  allAgents,
  llmBackends,
  llmBackendsLoaded = true,
  busy,
  error,
  onSave,
  onDelete,
  onRemoveSpawnRule,
}: {
  source?: string;
  spec?: AgentFormSpec | null;
  agent?: AgentDto;
  allAgents: AgentDto[];
  llmBackends: LlmBackend[];
  llmBackendsLoaded?: boolean;
  busy: boolean;
  error: string | null;
  onSave: (body: SaveAgent) => Promise<void>;
  onDelete?: () => void;
  onRemoveSpawnRule?: (caller: string, rule: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<AgentDraft>(() =>
    agent ? agentDraftOf(agent) : emptyAgentDraft(spec),
  );
  const [validationError, setValidationError] = useState<string | null>(null);
  const [backendPickerOpen, setBackendPickerOpen] = useState(false);
  const [newSpawnRule, setNewSpawnRule] = useState("");

  useEffect(() => {
    setDraft(agent ? agentDraftOf(agent) : emptyAgentDraft(spec));
    setValidationError(null);
  }, [agent?.name, agent?.updated_at]);

  const projectsQuery = useQuery({
    queryKey: settingsProjectsKey(source),
    queryFn: loadSettingsProjects(source),
  });
  const toolsQuery = useQuery({
    queryKey: toolsKey(source),
    queryFn: loadTools(source),
  });
  const savedAgentName = agent?.name;
  const mcpQuery = useQuery({
    queryKey: mcpServersKey(source, savedAgentName),
    queryFn: loadMcpServers(source, savedAgentName),
  });
  const knowledgeQuery = useQuery({
    queryKey: settingsKnowledgeKey(source),
    queryFn: loadSettingsKnowledge(source),
  });
  const secretsQuery = useQuery({
    queryKey: secretsKey(source),
    queryFn: loadSecrets(source),
  });

  const projects = projectsQuery.data ?? [];
  const activeTools = (toolsQuery.data?.tools ?? []).filter((t) => !t.archived_at);
  const mcpServers = mcpQuery.data?.servers ?? [];
  const [oauthBusyId, setOauthBusyId] = useState<string | null>(null);
  const [oauthError, setOauthError] = useState<string | null>(null);

  async function handleMcpSignIn(serverId: string, agentTarget?: string) {
    setOauthBusyId(serverId);
    setOauthError(null);
    const expectSource = agentTarget ? "agent" : "global";
    try {
      const started = await startMcpOAuth(serverId, agentTarget, source);
      window.open(started.authorize_url, "_blank", "noopener");
      // Poll briefly so the badge updates once the loopback callback lands.
      let tries = 0;
      const timer = window.setInterval(async () => {
        tries += 1;
        const res = await mcpQuery.refetch();
        const found = res.data?.servers.find((s) => s.id === serverId);
        if ((found?.oauth?.connected && found.oauth.source === expectSource) || tries >= 60) {
          window.clearInterval(timer);
          setOauthBusyId((cur) => (cur === serverId ? null : cur));
        }
      }, 2000);
    } catch (e) {
      setOauthError(e instanceof Error ? e.message : String(e));
      setOauthBusyId(null);
    }
  }

  async function handleMcpDisconnect(serverId: string, agentTarget?: string) {
    setOauthBusyId(serverId);
    setOauthError(null);
    try {
      await disconnectMcpOAuth(serverId, agentTarget, source);
      await mcpQuery.refetch();
    } catch (e) {
      setOauthError(e instanceof Error ? e.message : String(e));
    } finally {
      setOauthBusyId(null);
    }
  }
  const knowledgeBases = useMemo(
    () => sortKnowledgeForAgent(knowledgeQuery.data?.bases ?? [], draft.project),
    [knowledgeQuery.data?.bases, draft.project],
  );
  const secrets = useMemo(
    () => sortSecretsForAgent(secretsQuery.data?.secrets ?? [], draft.project),
    [secretsQuery.data?.secrets, draft.project],
  );

  const projectOptions = useMemo(
    () => [
      { value: "", label: "Global (no project)" },
      ...projects.map((p) => ({ value: p.id, label: p.name })),
    ],
    [projects],
  );

  const runtime = effectiveRuntime(draft, llmBackends);
  const provider = (draft.argumentValues.provider ?? "").trim();
  const runtimeFields = useMemo(
    () => runtimeFieldsFor(spec, runtime, provider),
    [spec, runtime, provider],
  );
  const toolsSchemaField = useMemo(() => spec?.fields.find((f) => f.name === "tools"), [spec]);
  const promptSchemaField = useMemo(
    () => spec?.fields.find((f) => f.name === "system_prompt"),
    [spec],
  );

  const hasNoLlmBackends = useMemo(
    () => llmBackendsLoaded && llmBackends.every((b) => isGroupBackend(b)),
    [llmBackendsLoaded, llmBackends],
  );

  const knownBackendIds = useMemo(() => new Set(llmBackends.map((b) => b.id)), [llmBackends]);
  const hasValidChainedBackend = draft.backends.some((row) => knownBackendIds.has(row.backend));
  const hasLegacyRuntime = draft.backends.length === 0 && draft.backend.trim().length > 0;
  const agentMissingLlmBackend =
    llmBackendsLoaded &&
    !hasNoLlmBackends &&
    !hasValidChainedBackend &&
    (!hasLegacyRuntime || agent?.runnable === false);

  const availableBackends = useMemo(() => {
    const used = new Set(draft.backends.map((r) => r.backend));
    return llmBackends.filter((b) => !used.has(b.id));
  }, [llmBackends, draft.backends]);

  const runtimeOptions = useMemo(
    () => [
      { value: "", label: "Select a runtime…" },
      ...(spec?.backends ?? []).map((b) => ({ value: b.id, label: `${b.label} (${b.id})` })),
    ],
    [spec],
  );

  const update = (patch: Partial<AgentDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setValidationError(null);
  };

  const setArg = (name: string, value: string) => {
    setDraft((prev) => ({
      ...prev,
      argumentValues: { ...prev.argumentValues, [name]: value },
    }));
  };

  const toggleInList = (list: string[], value: string) =>
    list.includes(value) ? list.filter((item) => item !== value) : [...list, value];

  const secretItems = useMemo<ComplexSelectItem[]>(() => {
    const known: ComplexSelectItem[] = secrets.map((secret) => {
      const scopeLabel = projectLabel(secret.project, projects);
      return {
        id: secretKey({ name: secret.name, project: secret.project ?? null }),
        label: secret.name,
        badge: scopeLabel,
        group: scopeLabel,
        description: secret.description ?? undefined,
        keywords: [secret.name, scopeLabel, ...(secret.description ? [secret.description] : [])],
      };
    });
    const knownIds = new Set(known.map((item) => item.id));
    for (const ref of draft.secrets) {
      const id = secretKey(ref);
      if (!knownIds.has(id)) {
        const scopeLabel = projectLabel(ref.project, projects);
        known.push({ id, label: ref.name, badge: scopeLabel, group: scopeLabel });
      }
    }
    return known;
  }, [secrets, draft.secrets, projects]);

  const selectedSecretIds = useMemo(
    () => draft.secrets.map((ref) => secretKey(ref)),
    [draft.secrets],
  );

  const toolItems = useMemo<ComplexSelectItem[]>(() => {
    const known: ComplexSelectItem[] = activeTools.map((tool) => {
      const label = tool.bin_name || tool.name;
      return {
        id: tool.id,
        label,
        badge: tool.system
          ? "system"
          : tool.project
            ? projectLabel(tool.project, projects)
            : undefined,
        group: tool.system ? "System" : "Custom",
        description: tool.description ?? undefined,
        keywords: [
          tool.name,
          tool.bin_name,
          tool.id,
          ...(tool.system ? ["system"] : ["custom"]),
          ...(tool.description ? [tool.description] : []),
        ],
      };
    });
    const knownIds = new Set(known.map((item) => item.id));
    for (const id of draft.bin_tools) {
      if (!knownIds.has(id)) {
        known.push({ id, label: id, group: "Custom" });
      }
    }
    return known;
  }, [activeTools, draft.bin_tools, projects]);

  const knowledgeItems = useMemo<ComplexSelectItem[]>(() => {
    const known: ComplexSelectItem[] = knowledgeBases.map((base) => {
      const group =
        base.level === "global"
          ? "Global"
          : base.level === "project"
            ? projectLabel(base.owner, projects)
            : "Agent";
      const badge = `${base.notes} ${base.notes === 1 ? "note" : "notes"}`;
      return {
        id: base.id,
        label: base.id,
        badge,
        group,
        description: base.description ?? undefined,
        keywords: [
          base.id,
          base.name,
          base.level,
          group,
          ...(base.description ? [base.description] : []),
        ],
      };
    });
    const knownIds = new Set(known.map((item) => item.id));
    for (const id of draft.knowledge) {
      if (!knownIds.has(id)) {
        known.push({ id, label: id, group: "Other" });
      }
    }
    return known;
  }, [knowledgeBases, draft.knowledge, projects]);

  const handleSecretsChange = (ids: string[]) => {
    const next: SecretRef[] = ids.map((id) => {
      const sep = id.indexOf("\u0001");
      if (sep < 0) return { name: id, project: null };
      const project = id.slice(0, sep);
      const name = id.slice(sep + 1);
      return { name, project: project || null };
    });
    update({ secrets: next });
  };

  const handleToggleBackend = (id: string) => {
    if (!id) return;
    if (draft.backends.some((r) => r.backend === id)) {
      update({ backends: draft.backends.filter((r) => r.backend !== id) });
    } else {
      update({ backends: [...draft.backends, { backend: id }] });
    }
  };

  const handleAddSpawnRule = () => {
    const trimmed = newSpawnRule.trim();
    if (!trimmed) return;
    if (!draft.can_spawn.includes(trimmed)) {
      update({ can_spawn: [...draft.can_spawn, trimmed] });
    }
    setNewSpawnRule("");
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const problem = agentDraftProblem(draft);
    if (problem) {
      setValidationError(problem);
      return;
    }
    await onSave(saveAgentBody(draft, spec, llmBackends, agent?.name ?? null));
  };

  const hasEnvValues = Boolean(
    draft.preludeText.trim() || draft.pathText.trim() || draft.envText.trim(),
  );
  const displayError = validationError ?? error;

  const canSpawnMatches = useMemo(() => {
    const map = new Map<string, number>();
    for (const rule of agent?.can_spawn ?? []) {
      if (typeof rule.matches === "number") map.set(rule.rule, rule.matches);
    }
    return map;
  }, [agent?.can_spawn]);

  return (
    <form
      data-slot="agent-form"
      aria-busy={busy}
      noValidate
      className="space-y-8"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <div
        data-slot="agent-actions-bar"
        className="bg-card/95 sticky top-0 z-20 -mx-5 -mt-5 flex flex-wrap items-center justify-between gap-3 rounded-t-xl border-b px-5 py-3 backdrop-blur-sm sm:-mx-6 sm:-mt-6 sm:px-6"
      >
        <div>
          {agent && onDelete && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={busy}
              disabledReason="Saving or deleting is in progress"
              data-slot="agent-delete"
              onClick={onDelete}
            >
              <Trash2 className="size-4" aria-hidden="true" />
              Delete agent
            </Button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button asChild variant="ghost" size="sm">
            <Link to={agentHref()}>Cancel</Link>
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={busy}
            disabledReason="Saving is in progress"
            data-slot="agent-save"
          >
            {busy && <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />}
            {agent ? "Save changes" : "Create agent"}
          </Button>
        </div>
      </div>

      {displayError && (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 text-destructive rounded-lg border px-4 py-3 text-sm"
        >
          {displayError}
        </div>
      )}

      {agentMissingLlmBackend && (
        <div
          role="alert"
          data-slot="agent-missing-llm-backend-banner"
          className="border-warning/40 bg-warning/10 space-y-3 rounded-xl border px-4 py-3.5"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium">
                No LLM backend configured — this agent will not work
              </p>
              <p className="text-muted-foreground text-xs leading-relaxed">
                {draft.backends.length > 0
                  ? "The LLM backend listed on this agent is not configured on this machine, so it cannot run or answer messages. Pick an available backend below and save to fix it."
                  : "This agent has no LLM backend assigned, so it cannot run or answer messages. Pick a backend below (or create a new one) and save to fix it."}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 pl-7">
            <Button
              type="button"
              size="sm"
              data-slot="agent-quick-add-backend"
              onClick={() => setBackendPickerOpen(true)}
            >
              <Plus className="size-3.5" aria-hidden="true" />
              Select LLM backend
            </Button>
            <Button asChild size="sm" variant="outline" className="shrink-0">
              <Link to={newLlmBackendHref()}>
                <Plus className="size-3.5" aria-hidden="true" />
                New LLM backend
              </Link>
            </Button>
          </div>
        </div>
      )}

      {/* 1. Identity */}
      <Section title="Agent">
        <div className="border-border/70 flex items-center gap-4 border-b pb-4">
          <AgentAvatarButton
            value={draft.avatar}
            source={source}
            disabled={busy}
            onChange={(avatar) => update({ avatar })}
          />
          <div className="min-w-0">
            <p className="text-sm font-medium">Avatar</p>
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
              Click the avatar to pick a picture, upload a custom image, or reset to default.
            </p>
          </div>
        </div>

        <div className="grid gap-x-5 gap-y-4 sm:grid-cols-2">
          <Field
            label="Name"
            hint={
              agent
                ? "Changing the name renames this agent in place and keeps its history."
                : "Short identifier used to address and launch this agent."
            }
          >
            {(control) => (
              <Input
                {...control}
                mono
                name="name"
                placeholder="e.g. coder"
                value={draft.name}
                onChange={(e) => update({ name: e.target.value })}
              />
            )}
          </Field>

          <Field
            label="Project"
            hint="Decides which project database, secrets, and knowledge bases this agent reaches."
          >
            {(control) => (
              <Select
                {...control}
                name="project"
                options={projectOptions}
                value={draft.project}
                onValueChange={(value) => update({ project: value })}
              />
            )}
          </Field>

          <Field
            label="Tags"
            hint="Comma-separated labels for filtering and grouping."
            className="sm:col-span-2"
          >
            {(control) => (
              <Input
                {...control}
                name="tags"
                placeholder="e.g. coding, ops"
                value={draft.tags}
                onChange={(e) => update({ tags: e.target.value })}
              />
            )}
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <SwitchRow
            label="Starred"
            hint="Pinned near the top and always shown in the Mine filter."
            checked={draft.starred}
            onCheckedChange={(checked) => update({ starred: checked })}
          />
          <SwitchRow
            label="Unattended"
            hint="Runs without a human watching; the Ask tool refuses so the agent decides and states assumptions."
            checked={draft.unattended}
            onCheckedChange={(checked) => update({ unattended: checked })}
          />
        </div>
      </Section>

      {/* 2. Secrets */}
      <Section
        title="Secrets"
        hint={
          <>
            Explicit allowlist of secrets decrypted and injected as environment variables into this
            agent’s runs. Manage values in{" "}
            <Link to="/settings/secrets" className="text-foreground underline underline-offset-4">
              Secrets
            </Link>
            .
          </>
        }
      >
        {secrets.length === 0 && draft.secrets.length === 0 ? (
          <p className="text-muted-foreground text-xs">No secrets stored on this machine yet.</p>
        ) : (
          <ComplexMultiSelect
            slot="agent-secrets-picker"
            title="Select secrets"
            placeholder="No secrets attached."
            searchPlaceholder="Search secrets by name, project, or description…"
            emptyText="No matching secrets."
            addLabel="Select secrets"
            editLabel="Edit secrets"
            items={secretItems}
            selectedIds={selectedSecretIds}
            onChange={handleSecretsChange}
          />
        )}
      </Section>

      {/* 3. Tools & MCP */}
      <Section
        title="Tools & MCP servers"
        hint="Configure code interpreters, ADI CLI tools (shimmed into PATH), and external MCP servers."
      >
        <div className="space-y-3">
          <p className="text-xs font-medium text-muted-foreground">Code interpreters</p>
          <div className="rounded-lg border px-3.5 py-2.5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium">Code-only mode</p>
                <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">
                  Restricts this agent to a single code interpreter tool with every other tool
                  exposed as a function.
                </p>
              </div>
              <div
                role="radiogroup"
                aria-label="Code-only mode"
                data-slot="agent-code-only-picker"
                data-value={draft.code_only}
                className="bg-muted inline-flex shrink-0 items-center rounded-lg p-0.5 text-xs"
              >
                {(
                  [
                    { value: "", label: "Off", icon: Wrench },
                    { value: "typescript", label: "TypeScript", icon: Code },
                    { value: "python", label: "Python", icon: Terminal },
                  ] as const
                ).map((option) => {
                  const Icon = option.icon;
                  const active = draft.code_only === option.value;
                  return (
                    <button
                      key={option.value || "off"}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => update({ code_only: option.value })}
                      className={cn(
                        "focus-visible:ring-ring/50 flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 transition-colors outline-none focus-visible:ring-2",
                        active
                          ? "bg-background text-foreground font-medium shadow-xs"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          {!draft.code_only && (
            <div className="grid gap-3 sm:grid-cols-2">
              <SwitchRow
                label="PyCode"
                hint="Enable a persistent Python interpreter tool beside Bash."
                checked={draft.pycode}
                onCheckedChange={(checked) => update({ pycode: checked })}
              />
              <SwitchRow
                label="TsCode"
                hint="Enable a persistent TypeScript (Bun) interpreter tool beside Bash."
                checked={draft.tscode}
                onCheckedChange={(checked) => update({ tscode: checked })}
              />
            </div>
          )}
        </div>

        {(activeTools.length > 0 || draft.bin_tools.length > 0) && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground">ADI tools</p>
            <ComplexMultiSelect
              slot="agent-tools-picker"
              title="Select ADI tools"
              placeholder="No ADI tools attached."
              searchPlaceholder="Search tools by name or description…"
              emptyText="No matching tools."
              addLabel="Select tools"
              editLabel="Edit tools"
              items={toolItems}
              selectedIds={draft.bin_tools}
              onChange={(nextIds) => update({ bin_tools: nextIds })}
            />
          </div>
        )}

        {toolsSchemaField && (
          <div className="grid gap-4 sm:grid-cols-2">
            <SchemaFieldControl
              field={toolsSchemaField}
              value={draft.argumentValues.tools ?? ""}
              onChange={(value) => setArg("tools", value)}
            />
          </div>
        )}

        {mcpServers.length > 0 && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground">MCP servers</p>
            {oauthError && <p className="text-xs text-destructive">{oauthError}</p>}
            <div className="grid gap-2 sm:grid-cols-2">
              {mcpServers.map((server) => {
                const checked = draft.mcp.includes(server.id);
                const missing = server.missing_secrets ?? [];
                const isHttpNoSecret =
                  server.transport?.kind === "http" && (server.required_secrets ?? []).length === 0;
                const oauthConnected = Boolean(server.oauth?.connected);
                const oauthSource = server.oauth?.source;
                const isAgentOverride = oauthConnected && oauthSource === "agent";
                const isGlobalInherited = oauthConnected && oauthSource === "global";
                const busy = oauthBusyId === server.id;
                return (
                  <label
                    key={server.id}
                    className={cn(
                      "flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-sm transition-colors",
                      checked ? "border-primary/50 bg-primary/5" : "hover:bg-muted/40",
                    )}
                  >
                    <input
                      type="checkbox"
                      className="mt-1 accent-primary"
                      checked={checked}
                      onChange={() => update({ mcp: toggleInList(draft.mcp, server.id) })}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1.5 font-mono text-xs font-medium">
                        {server.name || server.id}
                        {missing.length > 0 && (
                          <Badge variant="warning">Missing {missing.length} secret(s)</Badge>
                        )}
                        {isAgentOverride && <Badge variant="success">Connected (agent)</Badge>}
                        {isGlobalInherited && <Badge variant="success">Connected (global)</Badge>}
                        {(isHttpNoSecret || oauthConnected) && (
                          <span className="ml-auto flex items-center gap-1">
                            {isAgentOverride && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  void handleMcpDisconnect(server.id, savedAgentName);
                                }}
                                className="rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                              >
                                {busy ? "Removing…" : "Clear override"}
                              </button>
                            )}
                            {isGlobalInherited && savedAgentName && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  void handleMcpSignIn(server.id, savedAgentName);
                                }}
                                className="rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                              >
                                {busy ? "Waiting…" : "Override"}
                              </button>
                            )}
                            {isGlobalInherited && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  void handleMcpDisconnect(server.id, undefined);
                                }}
                                className="rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-muted-foreground hover:bg-muted disabled:opacity-50"
                              >
                                Disconnect
                              </button>
                            )}
                            {!oauthConnected && (
                              <>
                                {savedAgentName && (
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      void handleMcpSignIn(server.id, savedAgentName);
                                    }}
                                    className="rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                                  >
                                    {busy ? "Waiting…" : "Sign in (agent)"}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    void handleMcpSignIn(server.id, undefined);
                                  }}
                                  className="rounded border border-border/70 px-1.5 py-0.5 font-sans text-[11px] font-medium text-muted-foreground hover:bg-muted disabled:opacity-50"
                                >
                                  {busy ? "Waiting…" : "Global"}
                                </button>
                              </>
                            )}
                          </span>
                        )}
                      </span>
                      {server.description && (
                        <span className="text-muted-foreground mt-0.5 block text-xs">
                          {server.description}
                        </span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        )}
      </Section>

      {/* 4. System prompt */}
      <Section
        title="System prompt"
        hint={promptSchemaField?.hint || "Standing instructions prepended to every conversation."}
      >
        <SystemPromptField
          value={draft.argumentValues.system_prompt ?? ""}
          placeholder={promptSchemaField?.placeholder}
          source={source}
          onChange={(next) => setArg("system_prompt", next)}
        />
      </Section>

      {/* 5. LLM backends chain */}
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
                onMove={(to) => update({ backends: moveItem(draft.backends, index, to) })}
                onRemove={() => update({ backends: draft.backends.filter((_, i) => i !== index) })}
                onUpdateOverrides={(overrides) =>
                  update({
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
              onClick={() => setBackendPickerOpen(true)}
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
                      : availableBackends.length > 0
                        ? `Add another LLM backend… (${availableBackends.length} more available)`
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

      {/* 6. Runtime */}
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
                  onValueChange={(value) => update({ backend: value })}
                />
              )}
            </Field>
          )}

          {runtimeFields.map((field) => (
            <SchemaFieldControl
              key={field.name}
              field={field}
              value={draft.argumentValues[field.name] ?? ""}
              onChange={(value) => setArg(field.name, value)}
            />
          ))}
        </div>
      </Section>

      {/* 7. Knowledge & Dispatch */}
      <Section title="Knowledge & task dispatch">
        <div className="grid gap-3 sm:grid-cols-2">
          <SwitchRow
            label="Own memory"
            hint="Keep a dedicated agent memory knowledge base that this agent writes and others can read."
            checked={draft.memory}
            onCheckedChange={(checked) => update({ memory: checked })}
          />
          <SwitchRow
            label="Task dispatch"
            hint="Allow the dispatch tick to hand this agent ready tasks assigned to it."
            checked={draft.dispatch}
            onCheckedChange={(checked) => update({ dispatch: checked })}
          />
        </div>

        {(knowledgeBases.length > 0 || draft.knowledge.length > 0) && (
          <div className="space-y-2">
            <p className="text-xs font-medium text-muted-foreground">Knowledge bases</p>
            <ComplexMultiSelect
              slot="agent-knowledge-picker"
              title="Select knowledge bases"
              placeholder="No knowledge bases attached."
              searchPlaceholder="Search knowledge bases by id, scope, or description…"
              emptyText="No matching knowledge bases."
              addLabel="Select knowledge bases"
              editLabel="Edit knowledge"
              items={knowledgeItems}
              selectedIds={draft.knowledge}
              onChange={(nextIds) => update({ knowledge: nextIds })}
            />
          </div>
        )}
      </Section>

      {/* 8. Launching other agents */}
      <Section
        title="Launching other agents"
        hint="Exact agent names, globs (e.g. dr-*), project:<id>, or * that this agent's runs are allowed to spawn."
      >
        <div className="space-y-2">
          {draft.can_spawn.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {draft.can_spawn.map((rule) => {
                const matches = canSpawnMatches.get(rule);
                return (
                  <span
                    key={rule}
                    className="inline-flex items-center gap-1.5 rounded-md border bg-muted/40 px-2.5 py-1 font-mono text-xs"
                  >
                    {rule}
                    {typeof matches === "number" && (
                      <span className="text-muted-foreground">({matches})</span>
                    )}
                    <button
                      type="button"
                      aria-label={`Remove rule ${rule}`}
                      onClick={() =>
                        update({ can_spawn: draft.can_spawn.filter((r) => r !== rule) })
                      }
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-3" aria-hidden="true" />
                    </button>
                  </span>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Input
              mono
              className="max-w-xs"
              placeholder="agent-name, prefix-*, project:id, or *"
              value={newSpawnRule}
              onChange={(e) => setNewSpawnRule(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleAddSpawnRule();
                }
              }}
            />
            <Button type="button" variant="outline" size="sm" onClick={handleAddSpawnRule}>
              <Plus className="size-3.5" aria-hidden="true" />
              Add rule
            </Button>
          </div>
        </div>

        {agent && (agent.spawned_by ?? []).length > 0 && (
          <div className="space-y-2 pt-2">
            <p className="text-xs font-medium text-muted-foreground">Can be launched by</p>
            <ul className="divide-y rounded-lg border">
              {(agent.spawned_by ?? []).map((entry) => (
                <li
                  key={`${entry.caller}:${entry.via}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                >
                  <span className="flex flex-wrap items-center gap-2">
                    <Link
                      to={agentHref(entry.caller)}
                      className="font-mono font-medium underline-offset-4 hover:underline"
                    >
                      {entry.caller}
                    </Link>
                    {!entry.exact && (
                      <span className="text-muted-foreground">
                        via <code className="font-mono">{entry.via}</code>
                      </span>
                    )}
                  </span>
                  {entry.exact && onRemoveSpawnRule && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      disabledReason="Another action is in progress"
                      onClick={() => void onRemoveSpawnRule(entry.caller, entry.via)}
                    >
                      Revoke
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>

      {/* 9. Run environment */}
      <Disclosure
        title="Run environment"
        summary={hasEnvValues ? "Configured" : "Optional"}
        hint="Commands run before the opening message, extra PATH directories, and literal environment variables."
        defaultOpen={hasEnvValues}
      >
        <Field
          label="Prelude commands"
          hint="Shell commands run in order before the agent's first turn (one per line)."
        >
          {(control) => (
            <Textarea
              {...control}
              rows={3}
              className="font-mono text-xs"
              placeholder="git status --short"
              value={draft.preludeText}
              onChange={(e) => update({ preludeText: e.target.value })}
            />
          )}
        </Field>
        <Field
          label="Extra PATH directories"
          hint="Prepended to PATH ahead of the machine default (one per line; ~ and $HOME expand)."
        >
          {(control) => (
            <Textarea
              {...control}
              rows={2}
              className="font-mono text-xs"
              placeholder="~/.bun/bin"
              value={draft.pathText}
              onChange={(e) => update({ pathText: e.target.value })}
            />
          )}
        </Field>
        <Field label="Environment variables" hint="One KEY=VALUE per line. PATH is managed above.">
          {(control) => (
            <Textarea
              {...control}
              rows={3}
              className="font-mono text-xs"
              placeholder="RUST_LOG=info"
              value={draft.envText}
              onChange={(e) => update({ envText: e.target.value })}
            />
          )}
        </Field>
      </Disclosure>

      {backendPickerOpen && (
        <LlmBackendPickerModal
          backends={llmBackends}
          selectedIds={draft.backends.map((r) => r.backend)}
          onToggle={handleToggleBackend}
          onClose={() => setBackendPickerOpen(false)}
        />
      )}

      {/* Unused prop guard: allAgents may be used for future autocomplete */}
      <span className="hidden" data-agent-count={allAgents.length} />
    </form>
  );
}
