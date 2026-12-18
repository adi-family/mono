/*
 * LLM backends: the registry of ways an agent can answer a turn (single login+model configurations
 * and ordered fallback groups), the shared live holds recorded when a subscription runs out, and
 * the two global switching switches.
 *
 * The types mirror the native API's wire shapes (`/api/llm/backends*`, `/api/llm/settings`,
 * `/api/llm/holds/release`, and the `form` schema from `/api/agents`). Every read and write is
 * scoped to one machine (`source` is a paired node's petname, or `undefined` for this machine).
 */

export type LimitClass = "quota" | "rate" | "auth" | "transient" | "unknown";
export type HoldScope = "model" | "login";
export type ResumePolicy = "from_message" | "retry_after" | "fixed";

export type LimitRule = {
  match: string;
  class: string;
  scope: string;
  resume: string;
  fixed?: string | null;
};

export type Probe = {
  model?: string | null;
  prompt: string;
};

export type Hold = {
  credential: string;
  model?: string;
  class: string;
  until: number;
  reason?: string;
  set_by?: string;
  attempts?: number;
  describe: string;
};

export type LlmBackend = {
  id: string;
  label?: string;
  kind?: string;
  members?: string[];
  member_of?: string[];
  runtime?: string;
  model?: string;
  context_tokens?: number;
  settings?: string;
  provider?: string;
  base_url?: string;
  api_key_env?: string;
  software?: string;
  params?: Record<string, unknown>;
  limit_rules?: LimitRule[];
  probe?: Probe | null;
  created_at: number;
  updated_at: number;
  credential?: string;
  hold?: Hold | null;
  used_by?: string[];
  replayable?: boolean;
};

export type LlmSettings = {
  ask_on_switch: boolean;
  probe_every: number;
};

export type ContextWarning = {
  agent: string;
  backend: string;
  message: string;
};

export type DanglingRow = {
  agent: string;
  backend: string;
};

export type LlmBackendsState = {
  backends: LlmBackend[];
  settings: LlmSettings;
  context_warnings?: ContextWarning[];
  dangling?: DanglingRow[];
};

export type SaveLlmBackend = {
  id: string;
  label: string;
  kind: "single" | "group";
  members: string[];
  runtime: string;
  model: string;
  context_tokens: number;
  settings: string;
  provider: string;
  base_url: string;
  api_key_env: string;
  software: string;
  params: Record<string, unknown>;
  limit_rules: LimitRule[];
  probe: Probe | null;
  rename_from?: string | null;
};

export type TestLlmBackend = {
  id?: string;
  draft?: SaveLlmBackend;
};

export type TestResult = {
  verdict: "ok" | "rate_limited" | "failed" | string;
  message: string;
  elapsed_ms: number;
};

export type BackendModelOption = {
  id: string;
  label: string;
  description?: string;
  is_default?: boolean;
};

export type BackendModelsResponse = {
  models: BackendModelOption[];
  source: "sdk" | "fallback" | string;
  error?: string | null;
};

export type AgentFormOption = {
  value: string;
  label: string;
};

export type AgentBackendOption = {
  id: string;
  label: string;
  executor: string;
  model_placeholder?: string;
  model_suggestions?: string[];
};

export type AgentFormFieldKind =
  "text" | "textarea" | "number" | "select" | "checkbox" | "tool_picker" | "model_picker";

export type AgentFieldOwner = "agent" | "credential" | "dial";

export type AgentFormField = {
  name: string;
  label: string;
  type: AgentFormFieldKind;
  placeholder?: string;
  hint?: string;
  options?: AgentFormOption[];
  backend_ids?: string[];
  executors?: string[];
  providers?: string[];
  mono?: boolean;
  wide?: boolean;
  numeric?: boolean;
  required?: boolean;
  run_override?: boolean;
  owner?: AgentFieldOwner;
};

export type AgentFormSpec = {
  backends: AgentBackendOption[];
  fields: AgentFormField[];
};

export const ADI_HARNESS = "harness:adi";
export const CLAUDE_SDK_HARNESS = "harness:claude-sdk";
export const CREDENTIAL_FIELDS = ["settings", "provider", "base_url", "api_key_env"] as const;
export type CredentialFieldName = (typeof CREDENTIAL_FIELDS)[number];

/**
 * What `api_key_env` names on a runtime. The one field holds two different secrets: the provider's
 * API key on `harness:adi`, and the `claude` CLI's OAuth token on `harness:claude-sdk`. No other
 * runtime reads it. A name chosen for one role must never be carried into the other — an API key
 * handed to the CLI as its OAuth token replaces the local login with a credential it cannot use.
 */
export type ApiKeyEnvRole = "api-key" | "oauth-token";

export type RuntimeSoftwareCategory = {
  slug: string;
  label: string;
  binary: string;
};

/** A backend id is its file stem in `llm/backends/<id>.toml`: ASCII safe path segment. */
export const backendNamePattern = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

export type PresetCategory = "subscription" | "api";

export type BackendSetupPreset = {
  id: string;
  label: string;
  blurb: string;
  category: PresetCategory;
  suggestedId: string;
  suggestedLabel: string;
  runtime: string;
  provider?: string;
  model: string;
  contextTokens: number;
  apiKeyEnv?: string;
  apiKeyPlaceholder?: string;
  apiKeyHint?: string;
  baseUrl?: string;
  settings?: string;
  limitRules: readonly LimitRule[];
};

export type LlmBackendDraft = {
  id: string;
  label: string;
  kind: "single" | "group";
  members: string[];
  runtime: string;
  model: string;
  contextTokens: string;
  settings: string;
  provider: string;
  baseUrl: string;
  apiKeyEnv: string;
  software: string;
  dials: Record<string, string>;
  extraDials: string;
  rules: LimitRule[];
  probeOn: boolean;
  probeModel: string;
  probePrompt: string;
  /** Optional inline secret value to store in Secrets under `apiKeyEnv` when saving. */
  inlineApiKey: string;
};

export type BackendStatusFilter = "all" | "limited";
