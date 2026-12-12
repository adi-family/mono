import { settingsRequest } from "./settings-api";
import type { SoftwareInstall, SoftwareState } from "./software";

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

export function apiKeyEnvRole(runtime: string): ApiKeyEnvRole | null {
  if (runtime === ADI_HARNESS) return "api-key";
  if (runtime === CLAUDE_SDK_HARNESS) return "oauth-token";
  return null;
}

export type RuntimeSoftwareCategory = {
  slug: string;
  label: string;
  binary: string;
};

/**
 * Which Installed Software category powers a CLI-backed LLM runtime, or `null` for direct API
 * runtimes (`harness:adi`).
 */
export function softwareCategoryForRuntime(runtime: string): RuntimeSoftwareCategory | null {
  switch (runtime.trim()) {
    case "harness:claude-sdk":
    case "process:claude":
    case "pty:claude":
      return { slug: "claude-code", label: "Claude Code CLI", binary: "claude" };
    case "process:codex":
    case "pty:codex":
      return { slug: "codex", label: "Codex CLI", binary: "codex" };
    case "process:antigravity":
    case "pty:antigravity":
      return { slug: "antigravity", label: "Antigravity CLI", binary: "agy" };
    default:
      return null;
  }
}

/**
 * Build `<Select>` options for choosing an Installed Software source for a CLI runtime, along with
 * the installations list and the currently effective installation (explicit selection or category
 * default).
 */
export function softwareInstallChoices(
  software: SoftwareState | undefined,
  categorySlug: string,
  selectedId: string,
): {
  options: { value: string; label: string }[];
  installs: SoftwareInstall[];
  defaultInstall: SoftwareInstall | undefined;
  effectiveInstall: SoftwareInstall | undefined;
  missingSelected: boolean;
} {
  const installs = (software?.installs ?? []).filter((item) => item.category === categorySlug);
  const defaultInstall =
    installs.find((item) => item.is_default && item.available) ??
    installs.find((item) => item.available);

  const formatInstallOption = (item: SoftwareInstall): string => {
    const parts = [item.label];
    if (item.version) parts.push(item.version);
    const suffix: string[] = [];
    if (item.is_default) suffix.push("Default");
    if (!item.available) suffix.push("Missing");
    const tail = suffix.length ? ` (${suffix.join(", ")})` : "";
    return `${parts.join(" · ")}${tail}`;
  };

  const autoLabel = defaultInstall
    ? `Auto — ${defaultInstall.label}${defaultInstall.version ? ` · ${defaultInstall.version}` : ""}`
    : software
      ? "Auto — not detected on this machine"
      : "Auto — Installed software default";

  const options: { value: string; label: string }[] = [
    { value: "", label: autoLabel },
    ...installs.map((item) => ({ value: item.id, label: formatInstallOption(item) })),
  ];

  const trimmed = selectedId.trim();
  const explicit = trimmed ? installs.find((item) => item.id === trimmed) : undefined;
  const missingSelected = !!trimmed && !explicit;
  if (missingSelected) {
    options.push({ value: trimmed, label: `${trimmed} (not found)` });
  }

  return {
    options,
    installs,
    defaultInstall,
    effectiveInstall: trimmed ? explicit : defaultInstall,
    missingSelected,
  };
}

/** A backend id is its file stem in `llm/backends/<id>.toml`: ASCII safe path segment. */
export const backendNamePattern = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

// ---- Queries & URLs ------------------------------------------------------------------------

export const llmBackendsKey = (source?: string) => ["settings-llm-backends", source ?? ""] as const;
export const llmFormSpecKey = (source?: string) =>
  ["settings-llm-form-spec", source ?? ""] as const;
export const llmBackendModelsKey = (
  source: string | undefined,
  runtime: string,
  software: string,
  settings: string,
  apiKeyEnv = "",
) => ["settings-llm-backend-models", source ?? "", runtime, software, settings, apiKeyEnv] as const;

export const loadLlmBackends =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<LlmBackendsState>(source, "/llm/backends", undefined, signal);

export const loadLlmBackendModels =
  (
    source: string | undefined,
    params: {
      runtime: string;
      software: string;
      settings: string;
      apiKeyEnv?: string;
      refresh?: boolean;
    },
  ) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<BackendModelsResponse>(
      source,
      "/llm/backends/models",
      {
        runtime: params.runtime,
        software: params.software,
        settings: params.settings,
        api_key_env: params.apiKeyEnv ?? "",
        refresh: !!params.refresh,
      },
      signal,
    );

export const loadLlmFormSpec =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<AgentFormSpec> => {
    const response = await settingsRequest<{ form?: AgentFormSpec }>(
      source,
      "/agents",
      undefined,
      signal,
    );
    return response.form ?? fallbackFormSpec;
  };

/** Where an LLM backend's views live; the id travels in the query. */
export function llmBackendHref(id?: string): string {
  if (!id) return "/settings/llm-backends";
  return `/settings/llm-backends?${new URLSearchParams({ backend: id })}`;
}

export function newLlmBackendHref(options?: { kind?: "single" | "group"; clone?: string }): string {
  const params = new URLSearchParams({ new: "1" });
  if (options?.kind === "group") params.set("kind", "group");
  if (options?.clone) params.set("clone", options.clone);
  return `/settings/llm-backends?${params}`;
}

// ---- Fallback schema (used only if `/api/agents` has not loaded or is unavailable) ---------

export const CLAUDE_CANONICAL_MODELS = ["opus", "mythos", "haiku", "sonnet"] as const;

export const CUSTOM_MODEL_SENTINEL = "__custom__";

/**
 * Build `<Select>` choices for CLI-backed runtimes (Claude Code SDK/CLI, Codex, Antigravity),
 * preferring live options returned by the installed SDK/CLI and falling back seamlessly to static
 * suggestions while loading or offline.
 */
export function cliModelSelectOptions(
  liveModels: readonly BackendModelOption[] | undefined,
  fallbackSuggestions: readonly string[],
  currentModel: string,
): {
  options: { value: string; label: string }[];
  knownIds: Set<string>;
  isCustom: boolean;
} {
  const items: BackendModelOption[] =
    liveModels && liveModels.length > 0
      ? [...liveModels]
      : fallbackSuggestions.map((id, index) => ({
          id,
          label: id,
          is_default: index === 0,
        }));

  const knownIds = new Set(items.map((item) => item.id));
  const options: { value: string; label: string }[] = items.map((item) => {
    const base =
      item.label && item.label.toLowerCase() !== item.id.toLowerCase()
        ? `${item.label} (${item.id})`
        : item.id;
    return {
      value: item.id,
      label: item.is_default ? `${base} · Default` : base,
    };
  });
  options.push({ value: CUSTOM_MODEL_SENTINEL, label: "Custom model…" });

  const trimmed = currentModel.trim();
  const isCustom = !!trimmed && !knownIds.has(trimmed);
  return { options, knownIds, isCustom };
}

export const fallbackFormSpec: AgentFormSpec = {
  backends: [
    {
      id: "harness:claude-sdk",
      label: "harness · Claude SDK",
      executor: "harness",
      model_placeholder: "opus / mythos / haiku / sonnet",
      model_suggestions: [...CLAUDE_CANONICAL_MODELS],
    },
    {
      id: "harness:adi",
      label: "harness · ADI loop",
      executor: "harness",
      model_placeholder: "provider model, e.g. kimi-k2.6 / glm-5.2 / gemini-2.5-pro",
      model_suggestions: ["kimi-k3", "kimi-k2.6", "glm-5.2", "glm-4.7", "gemini-2.5-pro"],
    },
    {
      id: "process:antigravity",
      label: "process · Google Antigravity CLI",
      executor: "process",
      model_placeholder: "gemini-4-neon-high / gemini-3.8-flash-high",
      model_suggestions: ["gemini-4-neon-high", "gemini-4-argon-high", "gemini-3.8-flash-high"],
    },
    {
      id: "process:claude",
      label: "process · Claude CLI",
      executor: "process",
      model_placeholder: "opus / mythos / haiku / sonnet",
      model_suggestions: [...CLAUDE_CANONICAL_MODELS],
    },
    {
      id: "process:codex",
      label: "process · Codex CLI",
      executor: "process",
      model_placeholder: "gpt-5-codex",
      model_suggestions: ["gpt-5-codex"],
    },
    {
      id: "pty:claude",
      label: "pty · Claude CLI",
      executor: "pty",
      model_placeholder: "opus / mythos / haiku / sonnet",
      model_suggestions: [...CLAUDE_CANONICAL_MODELS],
    },
    {
      id: "pty:codex",
      label: "pty · Codex CLI",
      executor: "pty",
      model_placeholder: "gpt-5-codex",
      model_suggestions: ["gpt-5-codex"],
    },
    {
      id: "pty:antigravity",
      label: "pty · Google Antigravity CLI",
      executor: "pty",
      model_placeholder: "gemini-4-neon-high / gemini-3.8-flash-high",
      model_suggestions: ["gemini-4-neon-high", "gemini-4-argon-high", "gemini-3.8-flash-high"],
    },
  ],
  fields: [
    {
      name: "settings",
      label: "Settings file",
      type: "text",
      placeholder: "~/.claude/settings.glm.json",
      hint: "engine settings JSON (path or inline) — its `env` block chooses the account and models",
      backend_ids: ["harness:claude-sdk", "pty:antigravity", "process:antigravity"],
      mono: true,
      wide: true,
      owner: "credential",
    },
    {
      name: "provider",
      label: "Provider",
      type: "select",
      hint: "model provider the adi loop calls",
      backend_ids: [ADI_HARNESS],
      options: [
        { value: "", label: "— pick a provider —" },
        { value: "anthropic", label: "Anthropic" },
        { value: "openai", label: "OpenAI" },
        { value: "gemini", label: "Gemini" },
        { value: "openrouter", label: "OpenRouter" },
        { value: "monshoot", label: "Moonshoot" },
        { value: "zai", label: "Z.ai" },
        { value: "ollama", label: "Ollama" },
        { value: "llama-cpp", label: "llama.cpp" },
        { value: "uzu", label: "Mirai Labs" },
        { value: "openai-compatible", label: "OpenAI compatible" },
      ],
      owner: "credential",
    },
    {
      name: "api_key_env",
      label: "API key env",
      type: "text",
      placeholder: "OPENAI_API_KEY",
      hint: "environment variable read for the chosen provider",
      backend_ids: [ADI_HARNESS, CLAUDE_SDK_HARNESS],
      mono: true,
      owner: "credential",
    },
    {
      name: "base_url",
      label: "Base URL",
      type: "text",
      placeholder: "provider endpoint override",
      hint: "e.g. https://api.moonshot.ai/v1 · http://localhost:11434",
      backend_ids: [ADI_HARNESS],
      mono: true,
      wide: true,
      owner: "credential",
    },
  ],
};

// ---- Standard rule templates & vocabularies ------------------------------------------------

export const LIMIT_CLASSES: readonly { value: LimitClass; label: string; short: string }[] = [
  { value: "quota", label: "quota — plan spent; switch down the list", short: "quota" },
  { value: "rate", label: "rate — too fast; short hold & switch", short: "rate" },
  { value: "auth", label: "auth — broken login; stop and ask", short: "auth" },
  { value: "transient", label: "transient — blip; retry, no hold", short: "transient" },
  { value: "unknown", label: "unknown — unrecognised; stop and ask", short: "unknown" },
];

export const HOLD_SCOPES: readonly { value: HoldScope; label: string }[] = [
  { value: "model", label: "model — only this model is spent" },
  { value: "login", label: "login — the whole subscription is" },
];

export const RESUME_POLICIES: readonly { value: ResumePolicy; label: string }[] = [
  { value: "from_message", label: "from provider's message, else fallback" },
  { value: "retry_after", label: "from Retry-After header, else fallback" },
  { value: "fixed", label: "always use the fallback wait" },
];

export const SWEEP_CHOICES: readonly { value: number; label: string }[] = [
  { value: 0, label: "Never — let holds expire on their own" },
  { value: 60, label: "Every minute" },
  { value: 300, label: "Every 5 minutes" },
  { value: 900, label: "Every 15 minutes" },
  { value: 1800, label: "Every 30 minutes" },
  { value: 3600, label: "Every hour" },
];

export const CONTEXT_PRESETS: readonly { value: number; label: string }[] = [
  { value: 128_000, label: "128k" },
  { value: 200_000, label: "200k" },
  { value: 256_000, label: "256k" },
  { value: 1_000_000, label: "1M" },
];

export const STANDARD_CLAUDE_RULES: readonly LimitRule[] = [
  {
    match: "(?i)usage limit reached|5-hour limit|claude usage limit",
    class: "quota",
    scope: "login",
    resume: "from_message",
    fixed: "4h",
  },
  {
    match: "(?i)rate.?limit|too many requests|\\b429\\b",
    class: "rate",
    scope: "model",
    resume: "retry_after",
    fixed: "5m",
  },
  {
    match: "(?i)invalid api key|authentication_error|oauth token has expired|\\b401\\b",
    class: "auth",
    scope: "login",
    resume: "from_message",
    fixed: null,
  },
];

export const STANDARD_API_RULES: readonly LimitRule[] = [
  {
    match: "(?i)insufficient.?quota|credit balance|quota exceeded|billing",
    class: "quota",
    scope: "login",
    resume: "from_message",
    fixed: "4h",
  },
  {
    match: "(?i)rate.?limit|too many requests|\\b429\\b",
    class: "rate",
    scope: "model",
    resume: "retry_after",
    fixed: "5m",
  },
  {
    match: "(?i)invalid.?api.?key|unauthorized|authentication|invalid.?token|\\b401\\b",
    class: "auth",
    scope: "login",
    resume: "from_message",
    fixed: null,
  },
];

export function defaultRule(): LimitRule {
  return {
    match: "",
    class: "quota",
    scope: "model",
    resume: "from_message",
    fixed: "4h",
  };
}

export function sweepOptions(current: number): { value: string; label: string }[] {
  const choices = SWEEP_CHOICES.map((item) => ({ value: item.value, label: item.label }));
  if (!choices.some((item) => item.value === current)) {
    choices.push({ value: current, label: `Every ${current}s` });
    choices.sort((a, b) => a.value - b.value);
  }
  return choices.map((item) => ({ value: String(item.value), label: item.label }));
}

// ---- Guided setup presets ------------------------------------------------------------------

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

export const BACKEND_SETUP_PRESETS: readonly BackendSetupPreset[] = [
  {
    id: "claude-sdk",
    label: "Claude Code SDK",
    blurb: "Headless Claude Code using your Pro / Max login or a settings file.",
    category: "subscription",
    suggestedId: "claude-sdk",
    suggestedLabel: "Claude Code · Opus",
    runtime: "harness:claude-sdk",
    model: "opus",
    contextTokens: 200_000,
    limitRules: STANDARD_CLAUDE_RULES,
  },
  {
    id: "antigravity",
    label: "Google Antigravity",
    blurb: "Headless `agy` CLI on your Google account.",
    category: "subscription",
    suggestedId: "antigravity",
    suggestedLabel: "Antigravity · Gemini",
    runtime: "process:antigravity",
    model: "gemini-4-neon-high",
    contextTokens: 1_000_000,
    limitRules: STANDARD_API_RULES,
  },
  {
    id: "codex",
    label: "Codex CLI",
    blurb: "Headless Codex CLI using your ChatGPT / Codex login.",
    category: "subscription",
    suggestedId: "codex",
    suggestedLabel: "Codex CLI",
    runtime: "process:codex",
    model: "gpt-5-codex",
    contextTokens: 200_000,
    limitRules: STANDARD_API_RULES,
  },
  {
    id: "anthropic-api",
    label: "Anthropic API",
    blurb: "ADI loop calling Anthropic directly with an API key.",
    category: "api",
    suggestedId: "anthropic-api",
    suggestedLabel: "Anthropic API",
    runtime: ADI_HARNESS,
    provider: "anthropic",
    model: "claude-sonnet-5",
    contextTokens: 200_000,
    apiKeyEnv: "ANTHROPIC_API_KEY",
    apiKeyPlaceholder: "sk-ant-…",
    apiKeyHint: "From console.anthropic.com — saved encrypted in Secrets.",
    limitRules: STANDARD_API_RULES,
  },
  {
    id: "openai-api",
    label: "OpenAI API",
    blurb: "ADI loop calling OpenAI directly with an API key.",
    category: "api",
    suggestedId: "openai",
    suggestedLabel: "OpenAI API",
    runtime: ADI_HARNESS,
    provider: "openai",
    model: "gpt-5",
    contextTokens: 200_000,
    apiKeyEnv: "OPENAI_API_KEY",
    apiKeyPlaceholder: "sk-…",
    apiKeyHint: "From platform.openai.com — saved encrypted in Secrets.",
    limitRules: STANDARD_API_RULES,
  },
  {
    id: "gemini-api",
    label: "Gemini API",
    blurb: "ADI loop calling Google Gemini with an API key.",
    category: "api",
    suggestedId: "gemini",
    suggestedLabel: "Gemini API",
    runtime: ADI_HARNESS,
    provider: "gemini",
    model: "gemini-2.5-pro",
    contextTokens: 1_000_000,
    apiKeyEnv: "GEMINI_API_KEY",
    apiKeyPlaceholder: "AIza…",
    apiKeyHint: "From aistudio.google.com — saved encrypted in Secrets.",
    limitRules: STANDARD_API_RULES,
  },
  {
    id: "kimi",
    label: "Moonshoot",
    blurb: "ADI loop calling Moonshot's Kimi API with your key.",
    category: "api",
    suggestedId: "kimi",
    suggestedLabel: "Moonshoot",
    runtime: ADI_HARNESS,
    provider: "monshoot",
    model: "kimi-k2.6",
    contextTokens: 256_000,
    apiKeyEnv: "MOONSHOT_API_KEY",
    apiKeyPlaceholder: "sk-…",
    apiKeyHint: "From platform.moonshot.ai — saved encrypted in Secrets.",
    limitRules: STANDARD_API_RULES,
  },
  {
    id: "glm",
    label: "Z.ai",
    blurb: "ADI loop calling Z.ai's GLM API with your key.",
    category: "api",
    suggestedId: "glm",
    suggestedLabel: "Z.ai",
    runtime: ADI_HARNESS,
    provider: "zai",
    model: "glm-5.2",
    contextTokens: 128_000,
    apiKeyEnv: "Z_AI_API_KEY",
    apiKeyPlaceholder: "1a2b3c….x9y8z7",
    apiKeyHint: "From z.ai/model-api — saved encrypted in Secrets.",
    limitRules: STANDARD_API_RULES,
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    blurb: "ADI loop calling OpenRouter's unified API with your key.",
    category: "api",
    suggestedId: "openrouter",
    suggestedLabel: "OpenRouter",
    runtime: ADI_HARNESS,
    provider: "openrouter",
    model: "anthropic/claude-sonnet-4.5",
    contextTokens: 200_000,
    apiKeyEnv: "OPENROUTER_API_KEY",
    apiKeyPlaceholder: "sk-or-…",
    apiKeyHint: "From openrouter.ai/keys — saved encrypted in Secrets.",
    limitRules: STANDARD_API_RULES,
  },
  {
    id: "ollama",
    label: "Ollama",
    blurb: "Local models served by Ollama — no API key or subscription.",
    category: "api",
    suggestedId: "ollama",
    suggestedLabel: "Ollama",
    runtime: ADI_HARNESS,
    provider: "ollama",
    model: "qwen3:32b",
    contextTokens: 32_768,
    baseUrl: "http://localhost:11434",
    limitRules: [],
  },
  {
    id: "llama-cpp",
    label: "llama.cpp",
    blurb: "Local GGUF models served by llama-server or Llama.app — no API key required.",
    category: "api",
    suggestedId: "llama-cpp",
    suggestedLabel: "llama.cpp",
    runtime: ADI_HARNESS,
    provider: "llama-cpp",
    model: "local",
    contextTokens: 32_768,
    baseUrl: "http://127.0.0.1:8080",
    limitRules: [],
  },
  {
    id: "uzu",
    label: "Mirai Labs",
    blurb: "Local Apple Silicon inference served by uzu — no API key required.",
    category: "api",
    suggestedId: "uzu",
    suggestedLabel: "Mirai Labs",
    runtime: ADI_HARNESS,
    provider: "uzu",
    model: "trymirai/Qwen3.8-27B-M",
    contextTokens: 32_768,
    baseUrl: "http://127.0.0.1:8000",
    limitRules: [],
  },
  {
    id: "openai-compatible",
    label: "OpenAI compatible",
    blurb: "Any OpenAI-compatible chat completions endpoint (vLLM, LM Studio, proxies, etc.).",
    category: "api",
    suggestedId: "openai-compatible",
    suggestedLabel: "OpenAI compatible",
    runtime: ADI_HARNESS,
    provider: "openai-compatible",
    model: "default",
    contextTokens: 128_000,
    baseUrl: "http://127.0.0.1:8000/v1",
    limitRules: STANDARD_API_RULES,
  },
];

/** Default API key env var, base URL, and placeholder for each `harness:adi` provider. */
export const PROVIDER_KEY_DEFAULTS: Record<
  string,
  {
    env: string;
    placeholder: string;
    hint: string;
    models: string[];
    baseUrl?: string;
    keyless?: boolean;
    primaryBaseUrl?: boolean;
  }
> = {
  anthropic: {
    env: "ANTHROPIC_API_KEY",
    placeholder: "sk-ant-…",
    hint: "From console.anthropic.com.",
    models: ["claude-opus-4-8", "claude-sonnet-5", "claude-haiku-4-5"],
  },
  openai: {
    env: "OPENAI_API_KEY",
    placeholder: "sk-…",
    hint: "From platform.openai.com.",
    models: ["gpt-5", "gpt-5-mini", "o3"],
  },
  gemini: {
    env: "GEMINI_API_KEY",
    placeholder: "AIza…",
    hint: "From aistudio.google.com.",
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  openrouter: {
    env: "OPENROUTER_API_KEY",
    placeholder: "sk-or-…",
    hint: "From openrouter.ai/keys.",
    models: [
      "anthropic/claude-sonnet-4.5",
      "openai/gpt-5",
      "google/gemini-2.5-pro",
      "deepseek/deepseek-r1",
    ],
  },
  monshoot: {
    env: "MOONSHOT_API_KEY",
    placeholder: "sk-…",
    hint: "From platform.moonshot.ai.",
    models: ["kimi-k3", "kimi-k2.6"],
  },
  zai: {
    env: "Z_AI_API_KEY",
    placeholder: "1a2b3c….x9y8z7",
    hint: "From z.ai/model-api.",
    models: ["glm-5.3", "glm-5.2", "glm-4.7"],
  },
  ollama: {
    env: "",
    placeholder: "",
    hint: "Local Ollama server — no API key needed.",
    models: ["qwen3:32b", "llama3.3", "deepseek-r1:32b"],
    baseUrl: "http://localhost:11434",
    keyless: true,
    primaryBaseUrl: true,
  },
  "llama-cpp": {
    env: "",
    placeholder: "",
    hint: "Local llama.cpp server (llama-server or Llama.app) — no API key needed.",
    models: ["local"],
    baseUrl: "http://127.0.0.1:8080",
    keyless: true,
    primaryBaseUrl: true,
  },
  uzu: {
    env: "",
    placeholder: "",
    hint: "Local uzu (Mirai Labs) server — no API key needed.",
    models: ["trymirai/Qwen3.8-27B-M"],
    baseUrl: "http://127.0.0.1:8000",
    keyless: true,
    primaryBaseUrl: true,
  },
  "openai-compatible": {
    env: "",
    placeholder: "sk-…",
    hint: "Optional API key env var for your OpenAI-compatible endpoint.",
    models: ["default"],
    baseUrl: "http://127.0.0.1:8000/v1",
    primaryBaseUrl: true,
  },
};

/** Pick the first unused id derived from `base` (`kimi`, `kimi-2`, `kimi-3`, …). */
export function suggestUniqueId(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const clean =
    base
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "backend";
  if (!used.has(clean)) return clean;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${clean}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${clean}-${Date.now()}`;
}

// ---- Schema helpers (mirroring crates/adi-webapp/src/pages/llm_backends.rs) ----------------

export function backendExecutor(runtime: string): string {
  const index = runtime.indexOf(":");
  return index >= 0 ? runtime.slice(0, index) : runtime;
}

export function fieldApplies(field: AgentFormField, runtime: string, provider: string): boolean {
  const ids = field.backend_ids ?? [];
  const executors = field.executors ?? [];
  const providers = field.providers ?? [];
  if (ids.length === 0 && executors.length === 0 && providers.length === 0) return true;
  if (!runtime) return false;
  return (
    ids.includes(runtime) ||
    executors.includes(backendExecutor(runtime)) ||
    (runtime === ADI_HARNESS && !!provider && providers.includes(provider))
  );
}

export function fieldsFor(
  spec: AgentFormSpec,
  owner: AgentFieldOwner,
  runtime: string,
  provider: string,
): AgentFormField[] {
  return spec.fields.filter(
    (field) => field.owner === owner && fieldApplies(field, runtime, provider),
  );
}

export function declaredDials(spec?: AgentFormSpec | null): Set<string> {
  if (!spec) return new Set();
  return new Set(spec.fields.filter((field) => field.owner === "dial").map((field) => field.name));
}

export function modelSuggestionsFor(
  spec: AgentFormSpec,
  runtime: string,
  provider: string,
): string[] {
  const option = spec.backends.find((item) => item.id === runtime);
  const fromSpec = option?.model_suggestions ?? [];
  if (runtime === ADI_HARNESS && provider && PROVIDER_KEY_DEFAULTS[provider]) {
    return PROVIDER_KEY_DEFAULTS[provider].models;
  }
  return fromSpec;
}

/**
 * Split a backend's stored `params` into typed form controls (`dials`) and raw JSON (`extraDials`).
 * Mirrors `crates/adi-webapp/src/state.rs::split_dials` so no round-trip silently retypes a value.
 */
export function splitDials(
  params: Record<string, unknown> | undefined,
  declared: Set<string>,
): { dials: Record<string, string>; extraDials: string } {
  const dials: Record<string, string> = {};
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params ?? {})) {
    const isScalar =
      typeof value === "string" || typeof value === "number" || typeof value === "boolean";
    if (declared.has(key) && isScalar) {
      dials[key] = typeof value === "boolean" ? (value ? "true" : "") : String(value);
    } else {
      extra[key] = value;
    }
  }
  return {
    dials,
    extraDials: Object.keys(extra).length ? JSON.stringify(extra, null, 2) : "",
  };
}

export function parseExtraDials(
  raw: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        error: 'Extra dials must be a JSON object, like { "stop": ["\\n\\n"] }.',
      };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : "invalid JSON";
    return { ok: false, error: `Extra dials are not valid JSON: ${detail}` };
  }
}

export function dialValue(
  kind: AgentFormFieldKind | undefined,
  text: string,
): { ok: true; value: unknown } | { ok: false } {
  if (kind === "checkbox") return { ok: true, value: text === "true" };
  if (kind === "number") {
    const trimmed = text.trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return { ok: false };
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return { ok: false };
    return { ok: true, value: parsed };
  }
  return { ok: true, value: text };
}

// ---- Draft shape & conversion --------------------------------------------------------------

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

export const emptyDraft: LlmBackendDraft = {
  id: "",
  label: "",
  kind: "single",
  members: [],
  runtime: "",
  model: "",
  contextTokens: "",
  settings: "",
  provider: "",
  baseUrl: "",
  apiKeyEnv: "",
  software: "",
  dials: {},
  extraDials: "",
  rules: [],
  probeOn: false,
  probeModel: "",
  probePrompt: "ok",
  inlineApiKey: "",
};

export function draftOf(backend: LlmBackend, spec?: AgentFormSpec | null): LlmBackendDraft {
  const { dials, extraDials } = splitDials(backend.params, declaredDials(spec));
  return {
    id: backend.id,
    label: backend.label ?? "",
    kind: backend.kind === "group" ? "group" : "single",
    members: [...(backend.members ?? [])],
    runtime: backend.runtime ?? "",
    model: backend.model ?? "",
    contextTokens: backend.context_tokens ? String(backend.context_tokens) : "",
    settings: backend.settings ?? "",
    provider: backend.provider ?? "",
    baseUrl: backend.base_url ?? "",
    apiKeyEnv: backend.api_key_env ?? "",
    software: backend.software ?? "",
    dials,
    extraDials,
    rules: (backend.limit_rules ?? []).map((rule) => ({
      match: rule.match,
      class: rule.class || "quota",
      scope: rule.scope || "model",
      resume: rule.resume || "from_message",
      fixed: rule.fixed ?? null,
    })),
    probeOn: !!backend.probe,
    probeModel: backend.probe?.model ?? "",
    probePrompt: backend.probe?.prompt ?? "ok",
    inlineApiKey: "",
  };
}

/** Duplicate an existing backend into a new draft with a fresh unique id. */
export function cloneDraft(
  backend: LlmBackend,
  existingIds: Iterable<string>,
  spec?: AgentFormSpec | null,
): LlmBackendDraft {
  const base = draftOf(backend, spec);
  return {
    ...base,
    id: suggestUniqueId(backend.id, existingIds),
    label: base.label ? `${base.label} (copy)` : "",
  };
}

/**
 * Apply a setup preset to a draft, keeping a user-typed name unless `autoId` says the previous
 * name was auto-generated (or blank).
 */
export function applyBackendPreset(
  current: LlmBackendDraft,
  preset: BackendSetupPreset,
  existingIds: Iterable<string>,
  autoId: boolean,
): LlmBackendDraft {
  return {
    ...emptyDraft,
    id: autoId ? suggestUniqueId(preset.suggestedId, existingIds) : current.id,
    label: autoId ? preset.suggestedLabel : current.label,
    kind: "single",
    runtime: preset.runtime,
    provider: preset.provider ?? "",
    model: preset.model,
    contextTokens: preset.contextTokens ? String(preset.contextTokens) : "",
    apiKeyEnv: preset.apiKeyEnv ?? "",
    baseUrl: preset.baseUrl ?? "",
    settings: preset.settings ?? "",
    rules: preset.limitRules.map((rule) => ({ ...rule })),
    probeOn: false,
    probeModel: "",
    probePrompt: "ok",
    inlineApiKey: "",
  };
}

/**
 * Derive the hold credential key the same way `LlmBackendManifest::credential` does on the server,
 * so the editor can warn when another backend already shares this subscription.
 */
export function deriveCredential(
  draft: Pick<
    LlmBackendDraft,
    "kind" | "runtime" | "settings" | "provider" | "baseUrl" | "apiKeyEnv"
  >,
): string {
  if (draft.kind === "group") return "";
  const settings = draft.settings.trim();
  if (settings) return `settings:${settings}`;
  const parts = [draft.provider.trim(), draft.baseUrl.trim(), draft.apiKeyEnv.trim()].filter(
    Boolean,
  );
  if (parts.length) return parts.join("|");
  const runtime = draft.runtime.trim();
  return runtime ? `runtime:${runtime}` : "";
}

/** Existing backends that share the same derived credential as this draft. */
export function sharedCredentialBackends(
  draft: LlmBackendDraft,
  backends: LlmBackend[],
  editingId?: string,
): LlmBackend[] {
  const cred = deriveCredential(draft);
  if (!cred) return [];
  const normalize = (value: string) => value.replace(/^settings:~\//, "settings:/").toLowerCase();
  const target = normalize(cred);
  return backends.filter((item) => {
    if (item.kind === "group" || item.id === editingId) return false;
    const other = item.credential ?? "";
    if (!other) return false;
    if (other === cred) return true;
    // Match `~/...` against expanded `/Users/.../` paths by suffix when settings paths align.
    if (draft.settings.trim().startsWith("~/") && other.startsWith("settings:")) {
      const tail = draft.settings.trim().slice(1);
      return other.endsWith(tail);
    }
    return normalize(other) === target;
  });
}

export function buildDialParams(
  draft: Pick<LlmBackendDraft, "dials" | "extraDials">,
  spec?: AgentFormSpec | null,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const extra = parseExtraDials(draft.extraDials);
  if (!extra.ok) return extra;
  const params: Record<string, unknown> = { ...extra.value };
  for (const [name, raw] of Object.entries(draft.dials)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const field = spec?.fields.find((item) => item.name === name);
    const converted = dialValue(field?.type, trimmed);
    if (!converted.ok) {
      return { ok: false, error: `${name} takes a number, and “${trimmed}” is not one.` };
    }
    params[name] = converted.value;
  }
  for (const key of CREDENTIAL_FIELDS) {
    if (key in params) {
      return {
        ok: false,
        error: `“${key}” is a login field, not a dial — set it in Login instead of Extra dials.`,
      };
    }
  }
  if ("model" in params) {
    return {
      ok: false,
      error: "“model” has its own field — set it in Model instead of Extra dials.",
    };
  }
  return { ok: true, value: params };
}

/** Validate a draft before saving or testing (`forTest` relaxes the required id check). */
export function draftProblem(
  draft: LlmBackendDraft,
  spec: AgentFormSpec | null | undefined,
  options: { forTest?: boolean; editingId?: string; existingIds?: string[] } = {},
): string | null {
  const id = draft.id.trim();
  if (!options.forTest) {
    if (!id) return "Give the backend a name.";
    if (!backendNamePattern.test(id)) {
      return "Use ASCII letters, digits, '.', '-' or '_' for the name — it becomes the filename.";
    }
    if (options.existingIds && id !== options.editingId && options.existingIds.includes(id)) {
      return `A backend named “${id}” already exists. Pick a different name or edit that one.`;
    }
  }

  if (draft.kind === "group") {
    if (draft.members.length === 0) return "A group needs at least one member backend.";
    if (id && draft.members.includes(id)) return "A group cannot include itself as a member.";
    return null;
  }

  if (!draft.runtime.trim()) return "Pick a runtime for this backend.";

  const ctx = draft.contextTokens.trim();
  if (ctx && (!/^\d+$/.test(ctx) || !Number.isSafeInteger(Number(ctx)))) {
    return "Context window must be a whole number of tokens (for example 200000).";
  }

  const params = buildDialParams(draft, spec);
  if (!params.ok) return params.error;

  if (draft.inlineApiKey && !draft.apiKeyEnv.trim()) {
    return "Set an API key environment variable name before storing an API key.";
  }
  return null;
}

/** Build the wire payload for `POST /api/llm/backends/save` (and `draft` for `/test`). */
export function saveBody(
  draft: LlmBackendDraft,
  spec: AgentFormSpec | null | undefined,
  editingId?: string,
): SaveLlmBackend {
  const id = draft.id.trim();
  const renaming = !!editingId && editingId !== id;

  if (draft.kind === "group") {
    return {
      id,
      label: draft.label.trim(),
      kind: "group",
      members: draft.members.map((m) => m.trim()).filter(Boolean),
      runtime: "",
      model: "",
      context_tokens: 0,
      settings: "",
      provider: "",
      base_url: "",
      api_key_env: "",
      software: "",
      params: {},
      limit_rules: [],
      probe: null,
      ...(renaming ? { rename_from: editingId } : {}),
    };
  }

  const runtime = draft.runtime.trim();
  const provider = draft.provider.trim();
  const login = (name: CredentialFieldName, value: string): string => {
    const applies =
      spec?.fields.some(
        (field) =>
          field.name === name &&
          field.owner === "credential" &&
          fieldApplies(field, runtime, provider),
      ) ?? false;
    return applies ? value.trim() : "";
  };
  const params = buildDialParams(draft, spec);
  const contextTokens = Number.parseInt(draft.contextTokens.trim(), 10);

  return {
    id,
    label: draft.label.trim(),
    kind: "single",
    members: [],
    runtime,
    model: draft.model.trim(),
    context_tokens: Number.isFinite(contextTokens) && contextTokens > 0 ? contextTokens : 0,
    settings: login("settings", draft.settings),
    provider: login("provider", draft.provider),
    base_url: login("base_url", draft.baseUrl),
    api_key_env:
      runtime === CLAUDE_SDK_HARNESS
        ? draft.apiKeyEnv.trim()
        : login("api_key_env", draft.apiKeyEnv),
    software: softwareCategoryForRuntime(runtime) ? draft.software.trim() : "",
    params: params.ok ? params.value : {},
    limit_rules: draft.rules
      .filter((rule) => rule.match.trim().length > 0)
      .map((rule) => ({
        match: rule.match.trim(),
        class: rule.class || "quota",
        scope: rule.scope || "model",
        resume: rule.resume || "from_message",
        ...(rule.fixed?.trim() ? { fixed: rule.fixed.trim() } : {}),
      })),
    probe: draft.probeOn
      ? {
          ...(draft.probeModel.trim() ? { model: draft.probeModel.trim() } : {}),
          prompt: draft.probePrompt.trim() || "ok",
        }
      : null,
    ...(renaming ? { rename_from: editingId } : {}),
  };
}

/**
 * The pasted value a save should store in Secrets, and the name to store it under.
 *
 * Never for a name that is already stored. The paste field is only shown for a name with nothing
 * behind it, so a value still held when the name points at a stored secret was typed for a
 * different name, and writing it would replace a secret other backends rely on.
 */
export function inlineSecretToStore(
  draft: Pick<LlmBackendDraft, "apiKeyEnv" | "inlineApiKey">,
  storedNames: ReadonlySet<string>,
): { name: string; value: string } | undefined {
  const name = draft.apiKeyEnv.trim();
  if (!name || !draft.inlineApiKey || storedNames.has(name)) return undefined;
  return { name, value: draft.inlineApiKey };
}

// ---- Display, sorting & filtering ----------------------------------------------------------

export function displayName(backend: Pick<LlmBackend, "id" | "label">): string {
  return backend.label?.trim() || backend.id;
}

export function formatTokens(n: number): string {
  if (!n || n <= 0) return "";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.floor(n / 1_000)}k`;
  return String(n);
}

/** Shorten a long credential from the front so the distinguishing tail stays visible. */
export function shortCredential(credential: string): string {
  if (credential.length <= 32) return credential;
  return `…${credential.slice(-31)}`;
}

export type BackendStatusFilter = "all" | "limited";

export function isGroupBackend(backend: Pick<LlmBackend, "kind">): boolean {
  return backend.kind === "group";
}

/** Limited backends sort to the top so live holds are seen immediately; then alphabetical. */
export function sortBackends(backends: LlmBackend[]): LlmBackend[] {
  return [...backends].sort((a, b) => {
    const heldDiff = Number(!!b.hold) - Number(!!a.hold);
    if (heldDiff !== 0) return heldDiff;
    return displayName(a).localeCompare(displayName(b)) || a.id.localeCompare(b.id);
  });
}

export function filterBackends(
  backends: LlmBackend[],
  query: string,
  filter: BackendStatusFilter = "all",
): LlmBackend[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return backends.filter((backend) => {
    if (filter === "limited" && !backend.hold) return false;
    if (!words.length) return true;
    const text = [
      backend.id,
      backend.label,
      backend.kind,
      backend.runtime,
      backend.model,
      backend.provider,
      backend.credential,
      backend.api_key_env,
      ...(backend.used_by ?? []),
      ...(backend.members ?? []),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function moveMember(members: readonly string[], from: number, to: number): string[] {
  if (from < 0 || to < 0 || from >= members.length || to >= members.length || from === to) {
    return [...members];
  }
  const next = [...members];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}
