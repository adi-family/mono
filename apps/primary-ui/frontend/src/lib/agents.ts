import { AgentsStateDocument, type AgentFieldsFragment } from "../graphql/generated/graphql";
import { graphqlRequest, isRemoteGraphqlUnavailable } from "./graphql-client";
import {
  fieldApplies,
  type AgentFormField,
  type AgentFormSpec,
  type LlmBackend,
} from "./llm-backends";
import { loadKnowledge, type KnowledgeBaseDto, type KnowledgeState } from "./knowledge";
import type { Secret, SecretRef } from "./secrets";
import { settingsRequest, type SettingsProject } from "./settings-api";

export {
  fieldApplies,
  type AgentBackendOption,
  type AgentFormField,
  type AgentFormSpec,
  type LlmBackend,
} from "./llm-backends";
export {
  loadSettingsProjects,
  settingsProjectsKey,
  settingsRequest,
  type SettingsProject,
} from "./settings-api";
export type { KnowledgeBaseDto, KnowledgeState } from "./knowledge";
export type { Secret, SecretRef, SecretsState } from "./secrets";

/*
 * Agents: registered agent definitions on a machine, their model fallback chains, tools, MCP
 * servers, knowledge bases, spawn permissions, secrets, run environment, and machine-wide run
 * limits / spawn policy / auto-title settings.
 *
 * The types mirror the native API's wire shapes (`/api/agents*`, `/api/tools`, `/api/mcp`).
 */

export type AgentBackendRow = {
  backend: string;
  overrides?: Record<string, unknown>;
};

export type CanSpawnRule = {
  rule: string;
  matches?: number;
};

export type SpawnedBy = {
  caller: string;
  via: string;
  exact?: boolean;
};

export type SpawnRefusal = {
  caller: string;
  target: string;
  count?: number;
  last_at?: number;
};

export type ProjectRunLimit = {
  project: string;
  max_concurrent_runs?: number;
  running_runs?: number;
};

export type RunState = "running" | "waiting" | "idle" | string;

export type AdiReportsPolicy = "inherit" | "auto" | "confirm" | "disabled";

export type AgentDto = {
  name: string;
  backend: string;
  arguments?: Record<string, unknown>;
  executor: string;
  tags?: string[];
  starred?: boolean;
  project?: string | null;
  avatar?: string | null;
  avatar_url?: string | null;
  bin_tools?: string[];
  mcp?: string[];
  prelude?: string[];
  knowledge?: string[];
  memory?: boolean;
  dispatch?: boolean;
  can_spawn?: CanSpawnRule[];
  spawned_by?: SpawnedBy[];
  backends?: AgentBackendRow[];
  secrets?: SecretRef[];
  path?: string[];
  env?: Record<string, string>;
  created_by?: string;
  created_at: number;
  updated_at: number;
  unattended?: boolean;
  pycode?: boolean;
  tscode?: boolean;
  code_only?: string | null;
  adi_reports?: string;
  runnable?: boolean;
  running?: boolean;
  state?: RunState | null;
  at_run_limit?: boolean;
};

export type AgentsState = {
  agents: AgentDto[];
  form: AgentFormSpec;
  max_concurrent_runs?: number;
  running_runs?: number;
  project_run_limits?: ProjectRunLimit[];
  auto_title_enabled?: boolean;
  spawn_policy?: string;
  spawn_refusals?: SpawnRefusal[];
};

export type SaveAgent = {
  name: string;
  backend?: string | null;
  arguments: Record<string, unknown>;
  tags: string[];
  starred: boolean;
  project: string;
  avatar: string;
  bin_tools: string[];
  mcp: string[];
  prelude: string[];
  knowledge: string[];
  memory: boolean;
  dispatch: boolean;
  can_spawn: string[];
  backends: AgentBackendRow[];
  secrets: SecretRef[];
  path: string[];
  env: Record<string, string>;
  unattended: boolean;
  pycode: boolean;
  tscode: boolean;
  code_only: string;
  adi_reports?: string;
  rename_from?: string | null;
};

export type ToolDto = {
  id: string;
  name: string;
  description?: string | null;
  runtime: string;
  linked?: boolean;
  path?: string | null;
  bin_name: string;
  project?: string | null;
  system?: boolean;
  has_ui?: boolean;
  created_at: number;
  archived_at?: number | null;
};

export type ToolsState = {
  tools: ToolDto[];
  bin_dir: string;
};

export type McpOAuthStatusDto = {
  connected: boolean;
  source: "global" | "agent";
  expires_at?: number | null;
  has_refresh?: boolean;
  scope?: string | null;
};

export type McpTransportDto =
  | { kind: "http"; url: string; headers?: Record<string, unknown> }
  | { kind: "stdio"; command: string; args?: string[]; env?: Record<string, unknown> };

export type McpServerDto = {
  id: string;
  name: string;
  description?: string | null;
  project?: string | null;
  transport?: McpTransportDto;
  required_secrets?: string[];
  missing_secrets?: string[];
  oauth?: McpOAuthStatusDto | null;
  created_at: number;
  updated_at: number;
};

export type McpOAuthStarted = {
  authorize_url: string;
  redirect_uri: string;
};

export type McpServersState = {
  servers: McpServerDto[];
};

// ---- Queries & URLs ------------------------------------------------------------------------

export const agentsKey = (source?: string) => ["settings-agents", source ?? ""] as const;
export const toolsKey = (source?: string) => ["settings-tools", source ?? ""] as const;
export const mcpServersKey = (source?: string, agent?: string) =>
  ["settings-mcp", source ?? "", agent ?? ""] as const;
export const settingsKnowledgeKey = (source?: string) =>
  ["settings-knowledge", source ?? ""] as const;

function mapAgentFragment(agent: AgentFieldsFragment): AgentDto {
  return {
    name: agent.name,
    backend: agent.backend,
    arguments: (agent.arguments ?? {}) as Record<string, unknown>,
    executor: agent.executor,
    tags: agent.tags,
    starred: agent.starred,
    project: agent.project,
    avatar: agent.avatar,
    avatar_url: agent.avatarUrl,
    bin_tools: agent.binTools,
    mcp: agent.mcp,
    prelude: agent.prelude,
    knowledge: agent.knowledge,
    memory: agent.memory,
    dispatch: agent.dispatch,
    can_spawn: (agent.canSpawn ?? []) as CanSpawnRule[],
    spawned_by: (agent.spawnedBy ?? []) as SpawnedBy[],
    backends: (agent.backends ?? []) as AgentBackendRow[],
    secrets: (agent.secrets ?? []) as SecretRef[],
    path: agent.path,
    env: (agent.env ?? {}) as Record<string, string>,
    created_by: agent.createdBy,
    created_at: agent.createdAt,
    updated_at: agent.updatedAt,
    unattended: agent.unattended,
    pycode: agent.pycode,
    tscode: agent.tscode,
    code_only: agent.codeOnly,
    adi_reports: agent.adiReports ?? "inherit",
    runnable: agent.runnable,
    running: agent.running,
    state: agent.state,
    at_run_limit: agent.atRunLimit,
  };
}

export const loadAgents =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<AgentsState> => {
    try {
      const { agentsState } = await graphqlRequest(source, AgentsStateDocument, undefined, signal);
      return {
        agents: agentsState.agents.map(mapAgentFragment),
        form: agentsState.form as AgentFormSpec,
        max_concurrent_runs: agentsState.maxConcurrentRuns,
        running_runs: agentsState.runningRuns,
        project_run_limits: (agentsState.projectRunLimits ?? []) as ProjectRunLimit[],
        auto_title_enabled: agentsState.autoTitleEnabled,
        spawn_policy: agentsState.spawnPolicy as AgentsState["spawn_policy"],
        spawn_refusals: (agentsState.spawnRefusals ?? []) as SpawnRefusal[],
      };
    } catch (cause) {
      if (isRemoteGraphqlUnavailable(source, cause)) {
        return settingsRequest<AgentsState>(source, "/agents", undefined, signal);
      }
      throw cause;
    }
  };

export const loadTools =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<ToolsState>(source, "/tools", undefined, signal);

export const loadMcpServers =
  (source?: string, agent?: string) =>
  ({ signal }: { signal: AbortSignal }) => {
    const query = agent ? `?${new URLSearchParams({ agent })}` : "";
    return settingsRequest<McpServersState>(source, `/mcp${query}`, undefined, signal);
  };

export function startMcpOAuth(
  id: string,
  agent?: string,
  source?: string,
): Promise<McpOAuthStarted> {
  return settingsRequest<McpOAuthStarted>(
    source,
    "/mcp/oauth/start",
    agent ? { id, agent } : { id },
  );
}

export function disconnectMcpOAuth(
  id: string,
  agent?: string,
  source?: string,
): Promise<McpServersState> {
  return settingsRequest<McpServersState>(
    source,
    "/mcp/oauth/disconnect",
    agent ? { id, agent } : { id },
  );
}

export const loadSettingsKnowledge =
  (source?: string) =>
  (ctx: { signal: AbortSignal }): Promise<KnowledgeState> =>
    loadKnowledge(source)(ctx);

export function agentHref(name?: string): string {
  if (!name) return "/settings/agents";
  return `/settings/agents?${new URLSearchParams({ agent: name })}`;
}

export const newAgentHref = "/settings/agents?new=1";

// ---- Filtering, sorting & summaries --------------------------------------------------------

export type AgentsOwnerFilter = "mine" | "all";

/**
 * Mirrors `adi_webapp_api::types::created_by_is_mine`: unattributed definitions count as mine,
 * while definitions created by `automation` or `agent:<name>` do not.
 */
export function agentIsMine(agent: Pick<AgentDto, "created_by">): boolean {
  const by = (agent.created_by ?? "").trim();
  return by !== "automation" && !by.startsWith("agent:");
}

export function agentVisibleInFilter(
  agent: Pick<AgentDto, "created_by" | "starred">,
  filter: AgentsOwnerFilter,
): boolean {
  if (filter === "all") return true;
  return Boolean(agent.starred) || agentIsMine(agent);
}

/**
 * What the agent's primary model label is for the list row: either the first backend in its chain
 * (resolved against the LLM backends registry when available) or its legacy `arguments.model`.
 */
export function agentModelSummary(
  agent: AgentDto,
  llmBackends?: LlmBackend[],
): { primary: string; fallbackCount: number; chained: boolean } {
  const chain = agent.backends ?? [];
  if (chain.length > 0) {
    const head = chain[0];
    const overrideModel =
      typeof head.overrides?.model === "string" && head.overrides.model.trim()
        ? head.overrides.model.trim()
        : null;
    const known = llmBackends?.find((b) => b.id === head.backend);
    const primary = overrideModel || known?.model || known?.label || head.backend;
    return { primary, fallbackCount: Math.max(0, chain.length - 1), chained: true };
  }
  const argModel =
    typeof agent.arguments?.model === "string" && agent.arguments.model.trim()
      ? agent.arguments.model.trim()
      : "";
  return { primary: argModel, fallbackCount: 0, chained: false };
}

export function agentBackendSummary(agent: AgentDto, spec?: AgentFormSpec | null): string {
  const chain = agent.backends ?? [];
  if (chain.length > 0) {
    return chain.length === 1 ? chain[0].backend : `${chain[0].backend} +${chain.length - 1}`;
  }
  const opt = spec?.backends.find((b) => b.id === agent.backend);
  return opt?.label ?? agent.backend;
}

export function sortAgents(agents: AgentDto[]): AgentDto[] {
  return [...agents].sort((a, b) => {
    const aRunning = a.running ? 0 : 1;
    const bRunning = b.running ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    const aStarred = a.starred ? 0 : 1;
    const bStarred = b.starred ? 0 : 1;
    if (aStarred !== bStarred) return aStarred - bStarred;
    return a.name.localeCompare(b.name);
  });
}

export function filterAgents(
  agents: AgentDto[],
  query: string,
  ownerFilter: AgentsOwnerFilter,
  projectFilter: string,
): AgentDto[] {
  const needle = query.trim().toLowerCase();
  return sortAgents(
    agents.filter((agent) => {
      if (!agentVisibleInFilter(agent, ownerFilter)) return false;
      if (projectFilter === "__global__" && agent.project) return false;
      if (projectFilter && projectFilter !== "__global__" && agent.project !== projectFilter) {
        return false;
      }
      if (!needle) return true;
      const haystack = [
        agent.name,
        agent.backend,
        agent.executor,
        agent.project ?? "",
        ...(agent.tags ?? []),
        ...(agent.backends ?? []).map((b) => b.backend),
        typeof agent.arguments?.model === "string" ? agent.arguments.model : "",
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    }),
  );
}

export function agentStatus(agent: AgentDto): {
  label: string;
  tone: "running" | "waiting" | "idle";
} {
  if (agent.running || agent.state === "running") {
    return { label: "Running", tone: "running" };
  }
  if (agent.state === "waiting") {
    return { label: "Waiting", tone: "waiting" };
  }
  return { label: "Idle", tone: "idle" };
}

// ---- Editor form draft & serialization -----------------------------------------------------

/**
 * Top-level manifest fields that live outside `arguments`. Everything else in `form.fields`
 * is serialized into `arguments`.
 */
export const TOP_LEVEL_FIELDS = new Set([
  "name",
  "backend",
  "project",
  "tags",
  "starred",
  "unattended",
  "pycode",
  "tscode",
  "code_only",
  "adi_reports",
]);

/**
 * Schema fields rendered outside the Runtime section (either in Identity, Tools, System Prompt,
 * or belonging to LLM Backends rather than the agent).
 */
export const NOT_RUNTIME_FIELDS = new Set([
  "name",
  "project",
  "tags",
  "starred",
  "unattended",
  "pycode",
  "tscode",
  "code_only",
  "adi_reports",
  "tools",
  "system_prompt",
  "model",
  "provider",
  "base_url",
  "api_key_env",
]);

export type AgentDraft = {
  name: string;
  backend: string;
  project: string;
  avatar: string;
  tags: string;
  starred: boolean;
  unattended: boolean;
  pycode: boolean;
  tscode: boolean;
  code_only: string;
  adi_reports: AdiReportsPolicy;
  backends: AgentBackendRow[];
  /** Scalar string representations of schema-driven argument fields (including `tools` and `system_prompt`). */
  argumentValues: Record<string, string>;
  /** Raw original arguments map so unknown structured keys survive round-trips. */
  rawArguments: Record<string, unknown>;
  bin_tools: string[];
  mcp: string[];
  knowledge: string[];
  memory: boolean;
  dispatch: boolean;
  can_spawn: string[];
  secrets: SecretRef[];
  preludeText: string;
  pathText: string;
  envText: string;
};

export function scalarArgumentText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

export function formatLines(lines?: string[]): string {
  return (lines ?? []).join("\n");
}

export function parseLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function formatEnvVars(env?: Record<string, string>): string {
  if (!env) return "";
  return Object.entries(env)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
}

export function parseEnvVars(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1);
    if (key) out[key] = value;
  }
  return out;
}

export function parseTags(text: string): string[] {
  return text
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

export function emptyAgentDraft(spec?: AgentFormSpec | null, defaultProject = ""): AgentDraft {
  const defaultBackend = spec?.backends[0]?.id ?? "";
  return {
    name: "",
    backend: defaultBackend,
    project: defaultProject,
    avatar: "",
    tags: "",
    starred: false,
    unattended: false,
    pycode: false,
    tscode: false,
    code_only: "",
    adi_reports: "inherit",
    backends: [],
    argumentValues: {},
    rawArguments: {},
    bin_tools: [],
    mcp: [],
    knowledge: [],
    memory: false,
    dispatch: false,
    can_spawn: [],
    secrets: [],
    preludeText: "",
    pathText: "",
    envText: "",
  };
}

export function agentDraftOf(agent: AgentDto): AgentDraft {
  const rawArguments = { ...(agent.arguments ?? {}) };
  const argumentValues: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawArguments)) {
    const text = scalarArgumentText(value);
    if (text !== "") argumentValues[key] = text;
  }
  return {
    name: agent.name,
    backend: agent.backend,
    project: agent.project ?? "",
    avatar: agent.avatar ?? "",
    tags: (agent.tags ?? []).join(", "),
    starred: Boolean(agent.starred),
    unattended: Boolean(agent.unattended),
    pycode: Boolean(agent.pycode),
    tscode: Boolean(agent.tscode),
    code_only: agent.code_only ?? "",
    adi_reports: normalizeAdiReportsPolicy(agent.adi_reports),
    backends: (agent.backends ?? []).map((row) => ({
      backend: row.backend,
      overrides: row.overrides ? { ...row.overrides } : undefined,
    })),
    argumentValues,
    rawArguments,
    bin_tools: [...(agent.bin_tools ?? [])],
    mcp: [...(agent.mcp ?? [])],
    knowledge: [...(agent.knowledge ?? [])],
    memory: Boolean(agent.memory),
    dispatch: Boolean(agent.dispatch),
    can_spawn: (agent.can_spawn ?? []).map((item) => item.rule),
    secrets: (agent.secrets ?? []).map((s) => ({
      name: s.name,
      project: s.project ?? null,
    })),
    preludeText: formatLines(agent.prelude),
    pathText: formatLines(agent.path),
    envText: formatEnvVars(agent.env),
  };
}

/**
 * The effective runtime id for determining which schema fields apply: if the agent has a backend
 * chain, take the first single backend's runtime from the LLM backends registry; otherwise use
 * `draft.backend`.
 */
export function effectiveRuntime(
  draft: Pick<AgentDraft, "backend" | "backends">,
  llmBackends?: LlmBackend[],
): string {
  if (draft.backends.length > 0 && llmBackends) {
    const headId = draft.backends[0].backend;
    const found = llmBackends.find((b) => b.id === headId);
    if (found) {
      if (found.kind === "group" && found.members?.length) {
        const firstMember = llmBackends.find((b) => b.id === found.members?.[0]);
        if (firstMember?.runtime) return firstMember.runtime;
      }
      if (found.runtime) return found.runtime;
    }
  }
  return draft.backend;
}

export function runtimeFieldsFor(
  spec: AgentFormSpec | null | undefined,
  runtime: string,
  provider: string,
): AgentFormField[] {
  if (!spec) return [];
  return spec.fields.filter(
    (field) => !NOT_RUNTIME_FIELDS.has(field.name) && fieldApplies(field, runtime, provider),
  );
}

/**
 * Rebuilds `arguments` for `POST /api/agents/save`, preserving unknown structured keys while
 * updating all schema-owned fields cleanly.
 */
export function buildAgentArguments(
  draft: AgentDraft,
  spec: AgentFormSpec | null | undefined,
  runtime: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...draft.rawArguments };
  const provider = (draft.argumentValues.provider ?? "").trim();

  // Remove form-owned keys before repopulating so stale backend-specific fields don't linger.
  for (const key of [
    "system_prompt",
    "tools",
    "model",
    "permission_mode",
    "temperature",
    "max_turns",
  ]) {
    delete out[key];
  }
  for (const key of Object.keys(draft.argumentValues)) {
    if (!TOP_LEVEL_FIELDS.has(key)) delete out[key];
  }
  if (spec) {
    for (const field of spec.fields) {
      if (!TOP_LEVEL_FIELDS.has(field.name)) delete out[field.name];
    }
  }

  // System prompt preserves leading/trailing formatting if non-empty.
  const prompt = draft.argumentValues.system_prompt ?? "";
  if (prompt.trim().length > 0) {
    out.system_prompt = prompt;
  }

  // CLI tools scope (`arguments.tools`).
  const tools = (draft.argumentValues.tools ?? "").trim();
  if (tools.length > 0) {
    out.tools = tools;
  }

  // Legacy chainless fields (`model`, `provider`, `base_url`, `api_key_env`) only if already present
  // on a chainless agent.
  if (draft.backends.length === 0) {
    for (const key of ["model", "provider", "base_url", "api_key_env"]) {
      const value = (draft.argumentValues[key] ?? "").trim();
      if (value.length > 0) out[key] = value;
    }
  }

  // Schema-driven runtime fields that apply to the effective runtime.
  if (spec) {
    for (const field of spec.fields) {
      if (TOP_LEVEL_FIELDS.has(field.name) || NOT_RUNTIME_FIELDS.has(field.name)) continue;
      if (!fieldApplies(field, runtime, provider)) continue;
      const raw = draft.argumentValues[field.name] ?? "";
      if (field.type === "checkbox") {
        if (raw === "true") out[field.name] = true;
      } else if (field.type === "number" || field.numeric) {
        const trimmed = raw.trim();
        if (trimmed !== "") {
          const parsed = Number(trimmed);
          out[field.name] = Number.isFinite(parsed) ? parsed : trimmed;
        }
      } else {
        const trimmed = raw.trim();
        if (trimmed !== "") out[field.name] = trimmed;
      }
    }
  }

  return out;
}

export function agentDraftProblem(draft: AgentDraft): string | null {
  const name = draft.name.trim();
  if (!name) return "An agent name is required.";
  if (draft.backends.length === 0 && !draft.backend.trim()) {
    return "Pick at least one LLM backend, or choose a runtime.";
  }
  return null;
}

export function saveAgentBody(
  draft: AgentDraft,
  spec: AgentFormSpec | null | undefined,
  llmBackends?: LlmBackend[],
  editingName?: string | null,
): SaveAgent {
  const name = draft.name.trim();
  const chained = draft.backends.length > 0;
  const runtime = effectiveRuntime(draft, llmBackends);

  const backends: AgentBackendRow[] = draft.backends.map((row) => {
    const cleanedOverrides: Record<string, unknown> = {};
    if (row.overrides) {
      for (const [k, v] of Object.entries(row.overrides)) {
        if (v !== null && v !== undefined && v !== "") cleanedOverrides[k] = v;
      }
    }
    return Object.keys(cleanedOverrides).length > 0
      ? { backend: row.backend, overrides: cleanedOverrides }
      : { backend: row.backend };
  });

  return {
    name,
    backend: chained ? null : draft.backend.trim() || null,
    arguments: buildAgentArguments(draft, spec, runtime),
    tags: parseTags(draft.tags),
    starred: draft.starred,
    project: draft.project.trim(),
    avatar: draft.avatar.trim(),
    bin_tools: draft.bin_tools,
    mcp: draft.mcp,
    prelude: parseLines(draft.preludeText),
    knowledge: draft.knowledge,
    memory: draft.memory,
    dispatch: draft.dispatch,
    can_spawn: draft.can_spawn.map((r) => r.trim()).filter(Boolean),
    backends,
    secrets: draft.secrets,
    path: parseLines(draft.pathText),
    env: parseEnvVars(draft.envText),
    unattended: draft.unattended,
    pycode: draft.pycode,
    tscode: draft.tscode,
    code_only: draft.code_only.trim(),
    adi_reports: draft.adi_reports,
    rename_from: editingName && editingName !== name ? editingName : null,
  };
}

export function normalizeAdiReportsPolicy(raw?: string | null): AdiReportsPolicy {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "auto":
      return "auto";
    case "confirm":
      return "confirm";
    case "disabled":
      return "disabled";
    default:
      return "inherit";
  }
}

export function approveAdiReport(
  name: string,
  runId: string,
  awaitId: string,
  source?: string,
): Promise<{ awaits: unknown[] }> {
  return settingsRequest<{ awaits: unknown[] }>(source, "/agents/adi-report/approve", {
    name,
    run_id: runId,
    id: awaitId,
  });
}

export function declineAdiReport(
  name: string,
  runId: string,
  awaitId: string,
  source?: string,
): Promise<{ awaits: unknown[] }> {
  return settingsRequest<{ awaits: unknown[] }>(source, "/agents/adi-report/decline", {
    name,
    run_id: runId,
    id: awaitId,
  });
}

/** Moves an item in an array from `from` to `to` without mutating the input. */
export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) {
    return items;
  }
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Toggles a token inside a space-separated tool spec (e.g. `Bash Read Edit`). */
export function toggleToolToken(spec: string, token: string): string {
  const parts = spec
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  const index = parts.indexOf(token);
  if (index >= 0) {
    parts.splice(index, 1);
  } else {
    parts.push(token);
  }
  return parts.join(" ");
}

export function hasToolToken(spec: string, token: string): boolean {
  return spec
    .trim()
    .split(/\s+/)
    .some((p) => p === token);
}

/** Formats unix ms or unix seconds into a short relative age string. */
export function formatRelativeAge(timestamp: number, nowMs = Date.now()): string {
  if (!timestamp) return "never";
  // SpawnRefusal.last_at is in ms; AgentDto.updated_at is in seconds.
  const tsMs = timestamp > 1e12 ? timestamp : timestamp * 1000;
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

export function projectLabel(
  projectId: string | null | undefined,
  projects?: SettingsProject[],
): string {
  if (!projectId) return "Global";
  return projects?.find((p) => p.id === projectId)?.name ?? projectId;
}

export function secretKey(ref: Pick<SecretRef, "project" | "name">): string {
  return `${ref.project ?? ""}\u0001${ref.name}`;
}

export function sortSecretsForAgent(secrets: Secret[], agentProject: string): Secret[] {
  return [...secrets].sort((a, b) => {
    const aMatch = (a.project ?? "") === agentProject ? 0 : a.project ? 2 : 1;
    const bMatch = (b.project ?? "") === agentProject ? 0 : b.project ? 2 : 1;
    if (aMatch !== bMatch) return aMatch - bMatch;
    return (a.project ?? "").localeCompare(b.project ?? "") || a.name.localeCompare(b.name);
  });
}

export function sortKnowledgeForAgent(
  bases: KnowledgeBaseDto[],
  agentProject: string,
): KnowledgeBaseDto[] {
  return [...bases]
    .filter((b) => !b.memory)
    .sort((a, b) => {
      const rank = (base: KnowledgeBaseDto) => {
        if (base.level === "project" && base.owner === agentProject) return 0;
        if (base.level === "global") return 1;
        return 2;
      };
      return rank(a) - rank(b) || a.id.localeCompare(b.id);
    });
}
