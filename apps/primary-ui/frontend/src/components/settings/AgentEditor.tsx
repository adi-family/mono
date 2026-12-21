import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, LoaderCircle, Plus, Trash2 } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@design-system/ui";

import {
  agentDraftOf,
  agentDraftProblem,
  agentHref,
  effectiveRuntime,
  emptyAgentDraft,
  loadMcpServers,
  loadSettingsKnowledge,
  loadSettingsProjects,
  loadTools,
  mcpServersKey,
  projectLabel,
  runtimeFieldsFor,
  saveAgentBody,
  secretKey,
  settingsKnowledgeKey,
  settingsProjectsKey,
  sortKnowledgeForAgent,
  sortSecretsForAgent,
  toolsKey,
  type AgentDraft,
  type AgentDto,
  type AgentFormSpec,
  type LlmBackend,
  type SaveAgent,
  type SecretRef,
} from "../../lib/agents";
import { isGroupBackend, newLlmBackendHref } from "../../lib/llm-backends";
import { loadSecrets, secretsKey } from "../../lib/secrets";
import { ComplexMultiSelect, type ComplexSelectItem } from "./ComplexMultiSelect";
import { LlmBackendPickerModal } from "./LlmBackendPicker";
import { SystemPromptField } from "./SystemPromptField";
import { BackendsRuntimeSection } from "./agent-editor/BackendsRuntimeSection";
import { IdentitySection } from "./agent-editor/IdentitySection";
import { RunEnvironmentSection } from "./agent-editor/RunEnvironmentSection";
import { SpawnRulesSection } from "./agent-editor/SpawnRulesSection";
import { SwitchRow } from "./agent-editor/SwitchRow";
import { ToolsMcpSection } from "./agent-editor/ToolsMcpSection";
import { Section } from "./shared";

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
      const baseBadge = tool.system
        ? "system"
        : tool.project
          ? projectLabel(tool.project, projects)
          : undefined;
      return {
        id: tool.id,
        label,
        badge: tool.has_ui ? (baseBadge ? `${baseBadge} · UI` : "UI") : baseBadge,
        group: tool.system ? "System" : "Custom",
        description: tool.description ?? undefined,
        keywords: [
          tool.name,
          tool.bin_name,
          tool.id,
          ...(tool.system ? ["system"] : ["custom"]),
          ...(tool.has_ui ? ["ui", "snippet"] : []),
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

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const problem = agentDraftProblem(draft);
    if (problem) {
      setValidationError(problem);
      return;
    }
    await onSave(saveAgentBody(draft, spec, llmBackends, agent?.name ?? null));
  };

  const displayError = validationError ?? error;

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

      <IdentitySection
        isEditing={Boolean(agent)}
        source={source}
        busy={busy}
        draft={draft}
        projectOptions={projectOptions}
        onUpdate={update}
      />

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

      <ToolsMcpSection
        source={source}
        savedAgentName={savedAgentName}
        savedAgentMcp={agent?.mcp}
        draft={draft}
        activeTools={activeTools}
        activeToolsCount={activeTools.length}
        toolItems={toolItems}
        toolsSchemaField={toolsSchemaField}
        mcpServers={mcpServers}
        onRefetchMcp={() => mcpQuery.refetch()}
        onRefetchTools={() => toolsQuery.refetch()}
        onUpdate={update}
        onSetArg={setArg}
      />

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

      <BackendsRuntimeSection
        source={source}
        spec={spec}
        draft={draft}
        runtime={runtime}
        runtimeOptions={runtimeOptions}
        runtimeFields={runtimeFields}
        llmBackends={llmBackends}
        llmBackendsLoaded={llmBackendsLoaded}
        availableBackendsCount={availableBackends.length}
        hasNoLlmBackends={hasNoLlmBackends}
        agentMissingLlmBackend={agentMissingLlmBackend}
        onOpenBackendPicker={() => setBackendPickerOpen(true)}
        onUpdate={update}
        onSetArg={setArg}
      />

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

      <SpawnRulesSection
        agent={agent}
        draft={draft}
        busy={busy}
        onUpdate={update}
        onRemoveSpawnRule={onRemoveSpawnRule}
      />

      <RunEnvironmentSection draft={draft} onUpdate={update} />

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
