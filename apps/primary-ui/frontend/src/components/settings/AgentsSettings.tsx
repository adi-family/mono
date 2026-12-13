import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Check,
  LoaderCircle,
  Plus,
  Search,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";

import { Badge, Button, Card, Input, Select, SettingsSection, Switch, cn } from "@design-system/ui";

import {
  agentBackendSummary,
  agentHref,
  agentModelSummary,
  agentStatus,
  agentsKey,
  filterAgents,
  formatRelativeAge,
  loadAgents,
  loadSettingsProjects,
  newAgentHref,
  projectLabel,
  settingsProjectsKey,
  settingsRequest,
  type AgentDto,
  type AgentsOwnerFilter,
  type AgentsState,
  type SaveAgent,
} from "../../lib/agents";
import { sourceName } from "../../lib/app-chat-sources";
import {
  isGroupBackend,
  llmBackendsKey,
  loadLlmBackends,
  newLlmBackendHref,
} from "../../lib/llm-backends";
import { useSettingsSource } from "../../lib/settings-source";
import { AgentAvatar } from "../AgentAvatar";
import { chatQueryKeys } from "../../lib/app-chat-queries";
import { AgentEditor } from "./AgentEditor";
import { ConfirmDialog } from "./ConfirmDialog";

const description =
  "Agent definitions on this machine: model chains, tools, secrets, spawn permissions, and run limits.";

const statusVariant = {
  running: "success",
  waiting: "warning",
  idle: "muted",
} as const;

/**
 * Every agent mutation endpoint answers with the fresh `AgentsState`, replacing the cached query
 * immediately so the UI settles in a single round-trip.
 */
function useAgentActions(source?: string) {
  const cache = useQueryClient();
  const key = agentsKey(source);
  const pending = useRef(false);
  const carried = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function write(label: string, path: string, body: unknown): Promise<AgentsState | null> {
    if (pending.current) return null;
    pending.current = true;
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const state = await settingsRequest<AgentsState>(source, path, body);
      await cache.cancelQueries({ queryKey: key });
      cache.setQueryData(key, state);
      void cache.invalidateQueries({ queryKey: chatQueryKeys.agents(source) });
      return state;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request failed. Try again.");
      return null;
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return {
    busy,
    error,
    notice,
    announce: (message: string, carry = false) => {
      carried.current = carry;
      setNotice(message);
    },
    clear: () => {
      setError(null);
      setNotice(null);
    },
    moved: () => {
      if (carried.current) {
        carried.current = false;
        return;
      }
      setError(null);
      setNotice(null);
    },
    save: (body: SaveAgent) => write(`save:${body.name}`, "/agents/save", body),
    remove: (name: string) => write(`delete:${name}`, "/agents/delete", { name }),
    setRunLimit: (max_concurrent_runs: number, project?: string | null) =>
      write("limit", "/agents/limit", {
        max_concurrent_runs,
        ...(project ? { project } : {}),
      }),
    setAutoTitle: (enabled: boolean) => write("auto-title", "/agents/auto-title", { enabled }),
    setSpawnPolicy: (spawn_policy: string) =>
      write("spawn-policy", "/agents/spawn-policy", { spawn_policy }),
    setSpawnRule: (agent: string, rule: string, add: boolean) =>
      write(`spawn-rule:${agent}:${rule}`, "/agents/spawn-rule", { agent, rule, add }),
  };
}
type AgentActions = ReturnType<typeof useAgentActions>;

function NoLlmBackendBanner({
  machine,
  inEditor = false,
}: {
  machine: string;
  inEditor?: boolean;
}) {
  return (
    <div
      role="alert"
      data-slot="agents-no-llm-backend-banner"
      className="border-warning/40 bg-warning/10 flex flex-wrap items-start justify-between gap-4 rounded-xl border px-4 py-3.5"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <AlertTriangle className="text-warning mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium">
            {inEditor
              ? "No LLM backend configured — this agent will not work yet"
              : "No LLM backend configured"}
          </p>
          <p className="text-muted-foreground text-xs leading-relaxed">
            {inEditor
              ? `There are no LLM backends set up on ${machine}. Without one, this agent cannot run or answer messages. You can still edit and save its settings, then add a backend once one is ready.`
              : `Agents on ${machine} will not work until at least one LLM backend is set up. Connect a CLI subscription (Claude Code, Codex, Antigravity) or an API provider (Anthropic, OpenAI, Gemini, Ollama, etc.) first.`}
          </p>
        </div>
      </div>
      <Button asChild size="sm" className="shrink-0">
        <Link to={newLlmBackendHref()} data-slot="agents-setup-llm-backend">
          <Plus className="size-3.5" aria-hidden="true" />
          Set up LLM backend
        </Link>
      </Button>
    </div>
  );
}

function LoadProblem({ machine, query }: { machine: string; query: UseQueryResult<AgentsState> }) {
  return (
    <div role="alert" className="rounded-xl border p-6">
      <p>Couldn’t load the agents on {machine}.</p>
      <p className="text-muted-foreground mt-1 text-sm">
        {query.error instanceof Error ? query.error.message : "The request failed."}
      </p>
      <Button variant="outline" className="mt-4" onClick={() => void query.refetch()}>
        Try again
      </Button>
    </div>
  );
}

function AgentRow({
  agent,
  source,
  spec,
  llmBackends,
  projects,
  actions,
  onAskDelete,
}: {
  agent: AgentDto;
  source?: string;
  spec: AgentsState["form"];
  llmBackends: ReturnType<
    typeof useQuery<Awaited<ReturnType<ReturnType<typeof loadLlmBackends>>>>
  >["data"];
  projects: ReturnType<
    typeof useQuery<Awaited<ReturnType<ReturnType<typeof loadSettingsProjects>>>>
  >["data"];
  actions: AgentActions;
  onAskDelete: (agent: AgentDto) => void;
}) {
  const status = agentStatus(agent);
  const model = agentModelSummary(agent, llmBackends?.backends);
  const backendLabel = agentBackendSummary(agent, spec);
  const tags = agent.tags ?? [];

  return (
    <li
      data-slot="agent-row"
      data-agent={agent.name}
      className="flex flex-wrap items-center gap-x-4 gap-y-2.5 p-4"
    >
      <AgentAvatar avatar={agent.avatar} source={source} size="lg" />
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Link
            to={agentHref(agent.name)}
            className="focus-visible:ring-ring rounded-sm font-mono text-sm font-medium break-all underline-offset-4 outline-none hover:underline focus-visible:ring-2"
          >
            {agent.name}
          </Link>
          {agent.starred && (
            <Star className="size-3.5 fill-amber-400 text-amber-500" aria-label="Starred" />
          )}
          <Badge data-slot="agent-status" variant={statusVariant[status.tone]}>
            {status.label}
          </Badge>
          {agent.runnable === false && (
            <Badge variant="warning" data-slot="agent-needs-backend">
              Needs LLM backend
            </Badge>
          )}
          {agent.dispatch && <Badge variant="muted">Dispatch</Badge>}
          {agent.unattended && <Badge variant="muted">Unattended</Badge>}
          {agent.memory && <Badge variant="muted">Memory</Badge>}
        </div>

        <p className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span>
            Backend <span className="text-foreground font-mono">{backendLabel}</span>
          </span>
          {model.primary && (
            <span>
              Model{" "}
              <span className="text-foreground font-mono">
                {model.primary}
                {model.fallbackCount > 0 ? ` (+${model.fallbackCount})` : ""}
              </span>
            </span>
          )}
          <span>
            Project <span className="text-foreground">{projectLabel(agent.project, projects)}</span>
          </span>
          {agent.updated_at > 0 && <span>Updated {formatRelativeAge(agent.updated_at)}</span>}
        </p>

        {tags.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">
            {tags.map((tag) => (
              <Badge key={tag} variant="outline" className="text-[11px]">
                {tag}
              </Badge>
            ))}
          </div>
        )}
      </div>

      <div className="flex items-center gap-1.5">
        <Button asChild variant="outline" size="sm">
          <Link to={agentHref(agent.name)}>Configure</Link>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          disabled={actions.busy !== null}
          disabledReason="Another action is in progress"
          aria-label={`Delete ${agent.name}`}
          onClick={() => onAskDelete(agent)}
        >
          <Trash2 className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </li>
  );
}

function MachineControls({
  state,
  projects,
  actions,
}: {
  state: AgentsState;
  projects: ReturnType<
    typeof useQuery<Awaited<ReturnType<ReturnType<typeof loadSettingsProjects>>>>
  >["data"];
  actions: AgentActions;
}) {
  const maxRuns = state.max_concurrent_runs ?? 0;
  const runningRuns = state.running_runs ?? 0;
  const [limitInput, setLimitInput] = useState(String(maxRuns));
  const [editingLimit, setEditingLimit] = useState(false);

  useEffect(() => {
    setLimitInput(String(maxRuns));
  }, [maxRuns]);

  const saveLimit = async () => {
    const parsed = Math.max(0, Math.floor(Number(limitInput) || 0));
    const result = await actions.setRunLimit(parsed);
    if (result) {
      setEditingLimit(false);
      actions.announce(
        parsed === 0 ? "Concurrent run limit lifted." : `Concurrent run limit set to ${parsed}.`,
      );
    }
  };

  const policy = state.spawn_policy || "observe";
  const autoTitle = state.auto_title_enabled ?? true;
  const projectLimits = state.project_run_limits ?? [];

  return (
    <Card data-slot="agents-machine-controls" className="divide-y gap-0 p-0">
      {/* Concurrent run limit */}
      <div className="flex flex-wrap items-center justify-between gap-4 p-4">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">Concurrent run limit</p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {maxRuns === 0
              ? `${runningRuns} running · no limit`
              : `${runningRuns} of ${maxRuns} running`}
            . Applies to automatic launches; manual runs can override.
          </p>
          {projectLimits.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {projectLimits.map((row) => (
                <Badge key={row.project} variant="muted" className="font-mono text-[11px]">
                  {projectLabel(row.project, projects)}:{" "}
                  {row.max_concurrent_runs
                    ? `${row.running_runs ?? 0}/${row.max_concurrent_runs}`
                    : `${row.running_runs ?? 0} running`}
                </Badge>
              ))}
            </div>
          )}
        </div>
        {editingLimit ? (
          <div className="flex items-center gap-2">
            <Input
              type="number"
              min={0}
              className="w-24"
              aria-label="Max concurrent runs"
              value={limitInput}
              onChange={(e) => setLimitInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void saveLimit();
                }
              }}
            />
            <Button
              type="button"
              size="sm"
              disabled={actions.busy !== null}
              disabledReason="Saving limit"
              onClick={() => void saveLimit()}
            >
              Save
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setLimitInput(String(maxRuns));
                setEditingLimit(false);
              }}
            >
              Cancel
            </Button>
          </div>
        ) : (
          <Button type="button" variant="outline" size="sm" onClick={() => setEditingLimit(true)}>
            Change limit
          </Button>
        )}
      </div>

      {/* Auto-title */}
      <div className="flex items-center justify-between gap-4 p-4">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">Auto-title conversations</p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            Automatically name new chats from their opening message.
          </p>
        </div>
        <Switch
          aria-label="Auto-title conversations"
          checked={autoTitle}
          disabled={actions.busy !== null}
          onCheckedChange={(checked) => {
            void actions.setAutoTitle(checked).then((res) => {
              if (res) {
                actions.announce(checked ? "Auto-title enabled." : "Auto-title disabled.");
              }
            });
          }}
        />
      </div>

      {/* Spawn policy */}
      <div className="flex flex-wrap items-center justify-between gap-4 p-4">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">Agent-to-agent spawn policy</p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            In Observe mode, launches outside an agent’s{" "}
            <code className="font-mono">can_spawn</code> rules are allowed and logged. In Enforce
            mode, they are refused.
          </p>
        </div>
        <div className="w-36">
          <Select
            aria-label="Spawn policy"
            disabled={actions.busy !== null}
            options={[
              { value: "observe", label: "Observe" },
              { value: "enforce", label: "Enforce" },
            ]}
            value={policy}
            onValueChange={(value) => {
              void actions.setSpawnPolicy(value).then((res) => {
                if (res) actions.announce(`Spawn policy set to ${value}.`);
              });
            }}
          />
        </div>
      </div>
    </Card>
  );
}

export function AgentsSettings() {
  const [source] = useSettingsSource();
  const machine = source ? sourceName(source) : "this machine";
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const editingName = searchParams.get("agent");
  const isNew = searchParams.get("new") === "1";

  const [queryText, setQueryText] = useState("");
  const [ownerFilter, setOwnerFilter] = useState<AgentsOwnerFilter>("mine");
  const [projectFilter, setProjectFilter] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<AgentDto | null>(null);

  const actions = useAgentActions(source);

  useEffect(() => {
    actions.moved();
  }, [editingName, isNew, source]);

  const agentsQuery = useQuery({
    queryKey: agentsKey(source),
    queryFn: loadAgents(source),
    refetchInterval: editingName || isNew ? false : 15_000,
  });

  const llmBackendsQuery = useQuery({
    queryKey: llmBackendsKey(source),
    queryFn: loadLlmBackends(source),
  });

  const projectsQuery = useQuery({
    queryKey: settingsProjectsKey(source),
    queryFn: loadSettingsProjects(source),
  });

  const state = agentsQuery.data;
  const agents = state?.agents ?? [];
  const projects = projectsQuery.data ?? [];
  const llmBackends = llmBackendsQuery.data?.backends ?? [];
  const llmBackendsLoaded = llmBackendsQuery.isSuccess;
  const hasNoLlmBackends =
    llmBackendsLoaded && llmBackends.every((backend) => isGroupBackend(backend));

  const filteredAgents = useMemo(
    () => filterAgents(agents, queryText, ownerFilter, projectFilter),
    [agents, queryText, ownerFilter, projectFilter],
  );

  const projectFilterOptions = useMemo(
    () => [
      { value: "", label: "All projects" },
      { value: "__global__", label: "Global only" },
      ...projects.map((p) => ({ value: p.id, label: p.name })),
    ],
    [projects],
  );

  const handleDeleteConfirm = async () => {
    if (!confirmDelete) return;
    const name = confirmDelete.name;
    const res = await actions.remove(name);
    setConfirmDelete(null);
    if (res) {
      actions.announce(`Deleted agent “${name}”.`, true);
      if (editingName === name) {
        navigate(agentHref(), { replace: true });
      }
    }
  };

  // ---- Create / Edit view -------------------------------------------------------------------
  if (isNew || editingName) {
    const editingAgent = editingName ? agents.find((a) => a.name === editingName) : undefined;
    const missing = Boolean(editingName && state && !editingAgent);

    return (
      <SettingsSection
        title={isNew ? "New agent" : `Configure ${editingName}`}
        description={
          isNew
            ? "Define how this agent runs, which models it uses, and what tools or secrets it can reach."
            : "Update this agent’s model chain, runtime parameters, tools, secrets, or system prompt."
        }
        actions={
          <Button asChild variant="outline" size="sm">
            <Link to={agentHref()}>
              <ArrowLeft className="size-3.5" aria-hidden="true" />
              All agents
            </Link>
          </Button>
        }
      >
        {agentsQuery.isPending && !state ? (
          <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
            Loading agent configuration…
          </p>
        ) : agentsQuery.isError && !state ? (
          <LoadProblem machine={machine} query={agentsQuery} />
        ) : missing ? (
          <div
            role="alert"
            data-slot="agent-missing"
            className="rounded-xl border border-dashed p-8 text-center"
          >
            <p className="font-medium">No agent named “{editingName}”</p>
            <p className="text-muted-foreground mt-1.5 text-sm">
              It may have been deleted or renamed on {machine}.
            </p>
            <Button asChild variant="outline" className="mt-4">
              <Link to={agentHref()}>Back to agents</Link>
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            {hasNoLlmBackends && <NoLlmBackendBanner machine={machine} inEditor />}
            {actions.notice && (
              <div
                role="status"
                className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3.5 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
              >
                <span className="flex items-center gap-2">
                  <Check className="size-4 shrink-0" aria-hidden="true" />
                  {actions.notice}
                </span>
                <button
                  type="button"
                  aria-label="Dismiss"
                  onClick={actions.clear}
                  className="opacity-70 hover:opacity-100"
                >
                  <X className="size-4" aria-hidden="true" />
                </button>
              </div>
            )}
            <Card className="p-5 sm:p-6">
              <AgentEditor
                source={source}
                spec={state?.form}
                agent={editingAgent}
                allAgents={agents}
                llmBackends={llmBackends}
                llmBackendsLoaded={llmBackendsLoaded}
                busy={actions.busy !== null}
                error={actions.error}
                onSave={async (body) => {
                  const res = await actions.save(body);
                  if (res) {
                    actions.announce(
                      isNew ? `Created agent “${body.name}”.` : `Saved changes to “${body.name}”.`,
                      true,
                    );
                    navigate(agentHref(body.name), { replace: true });
                  }
                }}
                onDelete={editingAgent ? () => setConfirmDelete(editingAgent) : undefined}
                onRemoveSpawnRule={async (caller, rule) => {
                  const res = await actions.setSpawnRule(caller, rule, false);
                  if (res) actions.announce(`Revoked spawn permission from “${caller}”.`);
                }}
              />
            </Card>
          </div>
        )}

        {confirmDelete && (
          <ConfirmDialog
            title={`Delete “${confirmDelete.name}”?`}
            confirmLabel="Delete agent"
            busy={actions.busy !== null}
            onConfirm={() => void handleDeleteConfirm()}
            onClose={() => setConfirmDelete(null)}
          >
            Removes this agent definition. Past conversation logs remain on disk.
          </ConfirmDialog>
        )}
      </SettingsSection>
    );
  }

  // ---- List view ----------------------------------------------------------------------------
  return (
    <SettingsSection
      title="Agents"
      description={description}
      actions={
        <Button asChild data-slot="agent-new">
          <Link to={newAgentHref}>
            <Plus className="size-4" aria-hidden="true" />
            New agent
          </Link>
        </Button>
      }
    >
      {actions.notice && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 px-3.5 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          <span className="flex items-center gap-2">
            <Check className="size-4 shrink-0" aria-hidden="true" />
            {actions.notice}
          </span>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={actions.clear}
            className="opacity-70 hover:opacity-100"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {actions.error && (
        <div
          role="alert"
          className="border-destructive/40 bg-destructive/5 text-destructive flex items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-sm"
        >
          <span>{actions.error}</span>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={actions.clear}
            className="opacity-70 hover:opacity-100"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {agentsQuery.isPending && !state ? (
        <p role="status" className="text-muted-foreground flex items-center gap-2 text-sm">
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          Loading agents…
        </p>
      ) : agentsQuery.isError && !state ? (
        <LoadProblem machine={machine} query={agentsQuery} />
      ) : state ? (
        <div className="space-y-6">
          {hasNoLlmBackends && <NoLlmBackendBanner machine={machine} />}
          <MachineControls state={state} projects={projects} actions={actions} />

          {/* Filter toolbar */}
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-52 flex-1">
              <Search
                className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2"
                aria-hidden="true"
              />
              <Input
                type="search"
                className="pl-9"
                placeholder="Filter agents by name, model, backend, tag…"
                value={queryText}
                onChange={(e) => setQueryText(e.target.value)}
              />
            </div>

            <div
              role="group"
              aria-label="Agent ownership filter"
              className="inline-flex rounded-lg border p-0.5"
            >
              {(["mine", "all"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={ownerFilter === mode}
                  onClick={() => setOwnerFilter(mode)}
                  className={cn(
                    "rounded-md px-3 py-1 text-xs font-medium transition-colors",
                    ownerFilter === mode
                      ? "bg-secondary text-secondary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {mode === "mine" ? "Mine" : `All (${agents.length})`}
                </button>
              ))}
            </div>

            {projects.length > 0 && (
              <div className="w-44">
                <Select
                  aria-label="Filter by project"
                  options={projectFilterOptions}
                  value={projectFilter}
                  onValueChange={setProjectFilter}
                />
              </div>
            )}
          </div>

          {/* Agent list */}
          {filteredAgents.length === 0 ? (
            <div className="rounded-xl border border-dashed p-10 text-center">
              <Bot className="text-muted-foreground mx-auto size-8 opacity-60" aria-hidden="true" />
              <p className="mt-3 font-medium">
                {agents.length === 0 ? "No agents defined yet" : "No matching agents"}
              </p>
              <p className="text-muted-foreground mt-1 text-sm">
                {agents.length === 0
                  ? `Create your first agent on ${machine} to start running conversations and tasks.`
                  : ownerFilter === "mine" && !queryText && !projectFilter
                    ? "Try switching to All to see automation- or agent-created definitions."
                    : "Try adjusting your search or filter."}
              </p>
              {agents.length === 0 ? (
                <Button asChild className="mt-4">
                  <Link to={newAgentHref}>
                    <Plus className="size-4" aria-hidden="true" />
                    New agent
                  </Link>
                </Button>
              ) : (
                ownerFilter === "mine" && (
                  <Button
                    type="button"
                    variant="outline"
                    className="mt-4"
                    onClick={() => setOwnerFilter("all")}
                  >
                    Show all ({agents.length})
                  </Button>
                )
              )}
            </div>
          ) : (
            <Card className="gap-0 p-0 shadow-none">
              <ul className="divide-y">
                {filteredAgents.map((agent) => (
                  <AgentRow
                    key={agent.name}
                    agent={agent}
                    source={source}
                    spec={state.form}
                    llmBackends={llmBackendsQuery.data}
                    projects={projects}
                    actions={actions}
                    onAskDelete={setConfirmDelete}
                  />
                ))}
              </ul>
            </Card>
          )}
        </div>
      ) : null}

      {confirmDelete && (
        <ConfirmDialog
          title={`Delete “${confirmDelete.name}”?`}
          confirmLabel="Delete agent"
          busy={actions.busy !== null}
          onConfirm={() => void handleDeleteConfirm()}
          onClose={() => setConfirmDelete(null)}
        >
          Removes this agent definition. Past conversation logs remain on disk.
        </ConfirmDialog>
      )}
    </SettingsSection>
  );
}
