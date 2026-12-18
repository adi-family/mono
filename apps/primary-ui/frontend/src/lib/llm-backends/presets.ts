import type { SoftwareInstall, SoftwareState } from "../software";
import {
  ADI_HARNESS,
  CLAUDE_SDK_HARNESS,
  type AgentFormSpec,
  type ApiKeyEnvRole,
  type BackendModelOption,
  type BackendSetupPreset,
  type HoldScope,
  type LimitClass,
  type LimitRule,
  type ResumePolicy,
  type RuntimeSoftwareCategory,
} from "./types";

export function apiKeyEnvRole(runtime: string): ApiKeyEnvRole | null {
  if (runtime === ADI_HARNESS) return "api-key";
  if (runtime === CLAUDE_SDK_HARNESS) return "oauth-token";
  return null;
}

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

// ---- URLs ----------------------------------------------------------------------------------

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
