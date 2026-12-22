import type {
  AgentBackendRow,
  AgentDto,
  AgentFormSpec,
  AgentsState,
  LlmBackend,
  SaveAgent,
} from "./agents";
import { readSaved, writeSaved, type Saved } from "./saved-results";
import { settingsRequest } from "./settings-api";
import type { Secret, SecretsState } from "./secrets";
import type { LlmBackendsState } from "./llm-backends";
import type { SoftwareState } from "./software";

export interface AgentSetupSecret {
  env: string;
  label: string;
  hint?: string;
  placeholder?: string;
  required?: boolean;
}

export interface AgentSetupPreset {
  id: string;
  label: string;
  blurb: string;
  backend?: string;
  arguments?: Record<string, string>;
  fields?: string[];
  secret?: AgentSetupSecret | null;
  manual?: boolean;
}

export interface MetaFormSpec extends AgentFormSpec {
  presets?: AgentSetupPreset[];
}

export interface DetectedAccount {
  category: string;
  provider: string;
  email?: string | null;
  plan?: string | null;
  source: string;
}

export interface DetectedMigrationSource {
  tool: string;
  label: string;
  session_count: number;
  config_items?: number;
}

export interface MetaState {
  name: string;
  default_prompt: string;
  default_bin_tools?: string[];
  agent?: AgentDto | null;
  form: MetaFormSpec;
  detected_accounts?: DetectedAccount[];
  detected_migration_sources?: DetectedMigrationSource[];
}

export interface RuntimeGuide {
  question: string;
  note: string;
  options: ReadonlyArray<{ id: string; how: string }>;
}

export type OnboardingOptionKind = "llm-backend" | "cli" | "api";

export interface SubscriptionSetupGuide {
  softwareCategory: string;
  toolName: string;
  planSummary: string;
  installCommand?: string;
  installNote: string;
  loginCommand: string;
  loginNote: string;
  supportsOauthToken?: boolean;
}

export interface OnboardingOption {
  id: string;
  kind: OnboardingOptionKind;
  /** Plain-English name suitable for all users (e.g. "Claude", "ChatGPT"). */
  label: string;
  /** Provider brand name used in headings and summaries (e.g. "Claude", "ChatGPT", "Google Gemini"). */
  providerName: string;
  /** Company that receives prompts and files when agents run (e.g. "Anthropic", "OpenAI", "Google"). */
  dataRecipient: string;
  /** Bundled software icon slug (e.g. "claude-code", "codex", "antigravity", "gemini-cli"). */
  iconSlug?: string;
  /** Detected signed-in account email, when present in local login metadata. */
  accountEmail?: string;
  /** Detected subscription plan label (e.g. "Max plan", "Plus plan"), when known. */
  accountPlan?: string;
  /** Honest provenance describing where ADI found this login or key. */
  sourceLabel: string;
  /** True when usage draws from an existing subscription/login rather than pay-per-use API billing. */
  usesSubscription: boolean;
  /** For `kind === "cli"`, true when the required local tool binary is installed on this machine. */
  cliInstalled?: boolean;
  /** Setup steps shown when a user chooses a subscription whose local tool isn't installed yet. */
  subscriptionSetup?: SubscriptionSetupGuide;
  /** Optional headless OAuth token secret (e.g. `CLAUDE_CODE_OAUTH_TOKEN` for Claude on servers). */
  oauthTokenSecret?: AgentSetupSecret | null;
  /** Factual one-line provenance + usage-limits summary shown on the option card. */
  blurb: string;
  /** Runtime id (e.g. `harness:claude-sdk`, `process:codex`, `harness:adi`). */
  backend: string;
  /** When `kind === "llm-backend"`, references an existing LLM backend id. */
  llmBackendId?: string;
  /** Default arguments pinned when selecting this option (provider, default model, mode). */
  arguments: Record<string, string>;
  /** Optional API key secret descriptor. Required for API options, optional for local accounts. */
  secret?: AgentSetupSecret | null;
  /** Whether a local login, existing backend, or saved key is already available on this computer. */
  detected: boolean;
  /** Whether this is a mainstream provider shown upfront (vs secondary providers behind "More"). */
  featured: boolean;
  /** Suggested models offered inside the optional Advanced drawer. */
  modelSuggestions: string[];
  /** Primary permission/autonomy field name when applicable (`permission_mode`, `mode`, `approval`). */
  autonomyField?: string;
}

export const RUNTIME_GUIDES: readonly RuntimeGuide[] = [
  {
    question: "I have a Claude account",
    note: "Runs through your Claude Code login on this computer. Usage counts toward your plan limits.",
    options: [
      { id: "harness:claude-sdk", how: "Claude Code login" },
      { id: "pty:claude", how: "Claude interactive session" },
    ],
  },
  {
    question: "I have a ChatGPT account",
    note: "Runs through your Codex login on this computer. Usage counts toward your plan limits.",
    options: [
      { id: "process:codex", how: "Codex login" },
      { id: "pty:codex", how: "Codex interactive session" },
    ],
  },
  {
    question: "I have a Google account with Gemini",
    note: "Runs through your Google sign-in on this computer. Usage counts toward your plan limits.",
    options: [
      { id: "process:antigravity", how: "Google sign-in" },
      { id: "pty:antigravity", how: "Google interactive session" },
    ],
  },
  {
    question: "I want to connect with an API key",
    note: "Connect directly to Anthropic, OpenAI, Google, Moonshot, or Z.ai with your own API key.",
    options: [{ id: "harness:adi", how: "Direct API connection" }],
  },
];

// ---- SWR localStorage caches for instant frame-0 paint ------------------------------------

const META_CACHE_KEY = "adi.onboarding.meta.v1";
const BACKENDS_CACHE_KEY = "adi.onboarding.llm-backends.v1";
const SECRETS_CACHE_KEY = "adi.onboarding.secrets.v1";
const AGENTS_CACHE_KEY = "adi.onboarding.agents.v1";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseMetaState(payload: unknown): MetaState {
  if (!isRecord(payload) || typeof payload.name !== "string" || !isRecord(payload.form)) {
    throw new Error("Invalid meta state");
  }
  return payload as unknown as MetaState;
}

function parseBackendsState(payload: unknown): LlmBackendsState {
  if (!isRecord(payload) || !Array.isArray(payload.backends)) {
    throw new Error("Invalid LLM backends state");
  }
  return payload as unknown as LlmBackendsState;
}

function parseSecretsState(payload: unknown): SecretsState {
  if (!isRecord(payload) || !Array.isArray(payload.secrets)) {
    throw new Error("Invalid secrets state");
  }
  return payload as unknown as SecretsState;
}

function parseAgentsState(payload: unknown): AgentsState {
  if (!isRecord(payload) || !Array.isArray(payload.agents)) {
    throw new Error("Invalid agents state");
  }
  return payload as unknown as AgentsState;
}

export function readCachedMeta(source?: string): Saved<MetaState> | undefined {
  return readSaved(`${META_CACHE_KEY}:${source ?? "local"}`, parseMetaState);
}

export function readCachedOnboardingBackends(source?: string): Saved<LlmBackendsState> | undefined {
  return readSaved(`${BACKENDS_CACHE_KEY}:${source ?? "local"}`, parseBackendsState);
}

export function readCachedOnboardingSecrets(source?: string): Saved<SecretsState> | undefined {
  return readSaved(`${SECRETS_CACHE_KEY}:${source ?? "local"}`, parseSecretsState);
}

export function readCachedOnboardingAgents(source?: string): Saved<AgentsState> | undefined {
  return readSaved(`${AGENTS_CACHE_KEY}:${source ?? "local"}`, parseAgentsState);
}

export const metaKey = (source?: string) => ["meta-state", source ?? ""] as const;

export const loadMeta =
  (source?: string) =>
  async ({ signal }: { signal: AbortSignal }): Promise<MetaState> => {
    const data = await settingsRequest<MetaState>(source, "/meta", undefined, signal);
    writeSaved(`${META_CACHE_KEY}:${source ?? "local"}`, data);
    return data;
  };

export function cacheOnboardingBackends(source: string | undefined, state: LlmBackendsState): void {
  writeSaved(`${BACKENDS_CACHE_KEY}:${source ?? "local"}`, state);
}

export function cacheOnboardingSecrets(source: string | undefined, state: SecretsState): void {
  writeSaved(`${SECRETS_CACHE_KEY}:${source ?? "local"}`, state);
}

export function cacheOnboardingAgents(source: string | undefined, state: AgentsState): void {
  writeSaved(`${AGENTS_CACHE_KEY}:${source ?? "local"}`, state);
}

// ---- Provider descriptors & option builder ------------------------------------------------

interface LocalAccountDescriptor {
  id: string;
  softwareCategory: string;
  label: string;
  providerName: string;
  dataRecipient: string;
  iconSlug: string;
  sourceLabel: string;
  backend: string;
  arguments: Record<string, string>;
  autonomyField?: string;
  secret: AgentSetupSecret;
  oauthTokenSecret?: AgentSetupSecret;
  subscriptionSetup: SubscriptionSetupGuide;
  fallbackModels: string[];
}

const KNOWN_LOCAL_ACCOUNTS: readonly LocalAccountDescriptor[] = [
  {
    id: "claude-sdk",
    softwareCategory: "claude-code",
    label: "Claude",
    providerName: "Claude",
    dataRecipient: "Anthropic",
    iconSlug: "claude-code",
    sourceLabel: "Claude Code login",
    backend: "harness:claude-sdk",
    arguments: {},
    autonomyField: "permission_mode",
    secret: {
      env: "ANTHROPIC_API_KEY",
      label: "Anthropic API key",
      hint: "Optional — leave blank to use your Claude Code login.",
      placeholder: "sk-ant-…",
      required: false,
    },
    oauthTokenSecret: {
      env: "CLAUDE_CODE_OAUTH_TOKEN",
      label: "Claude OAuth token (optional for servers)",
      hint: "On a headless server, run claude setup-token on your computer and paste the token here.",
      placeholder: "sk-ant-oat01-…",
      required: false,
    },
    subscriptionSetup: {
      softwareCategory: "claude-code",
      toolName: "Claude Code",
      planSummary: "Claude Pro or Max subscription",
      installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
      installNote: "Install Claude Code on this machine.",
      loginCommand: "claude login",
      loginNote:
        "Sign in on this machine, or run claude setup-token on your computer and paste the token below.",
      supportsOauthToken: true,
    },
    fallbackModels: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
  },
  {
    id: "antigravity",
    softwareCategory: "antigravity",
    label: "Google Gemini",
    providerName: "Google Gemini",
    dataRecipient: "Google",
    iconSlug: "antigravity",
    sourceLabel: "Antigravity login",
    backend: "process:antigravity",
    arguments: { mode: "auto" },
    autonomyField: "mode",
    secret: {
      env: "GEMINI_API_KEY",
      label: "Google AI API key",
      hint: "Optional — leave blank to use your local Google login.",
      placeholder: "AIza…",
      required: false,
    },
    subscriptionSetup: {
      softwareCategory: "antigravity",
      toolName: "Antigravity",
      planSummary: "Google account with Gemini",
      installCommand: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      installNote: "Install Antigravity on this machine so ADI can use your Google login.",
      loginCommand: "agy login",
      loginNote: "Sign in to your Google account on this machine, then check again.",
    },
    fallbackModels: ["gemini-2.5-pro", "gemini-2.5-flash"],
  },
  {
    id: "codex",
    softwareCategory: "codex",
    label: "ChatGPT",
    providerName: "ChatGPT",
    dataRecipient: "OpenAI",
    iconSlug: "codex",
    sourceLabel: "Codex login",
    backend: "process:codex",
    arguments: { approval: "on-request" },
    autonomyField: "approval",
    secret: {
      env: "OPENAI_API_KEY",
      label: "OpenAI API key",
      hint: "Optional — leave blank to use your Codex login.",
      placeholder: "sk-…",
      required: false,
    },
    subscriptionSetup: {
      softwareCategory: "codex",
      toolName: "Codex",
      planSummary: "ChatGPT Plus, Pro, or Team subscription",
      installCommand: "npm install -g @openai/codex",
      installNote: "Install Codex on this machine.",
      loginCommand: "codex login --device-auth",
      loginNote: "Use device auth on a server without a browser, or run codex login locally.",
    },
    fallbackModels: ["gpt-5.3-codex", "gpt-5.4"],
  },
];

interface KeyProviderDescriptor {
  id: string;
  label: string;
  providerName: string;
  dataRecipient: string;
  iconSlug?: string;
  provider: string;
  defaultModel: string;
  featured: boolean;
  models: string[];
  secret: AgentSetupSecret;
}

const KNOWN_KEY_PROVIDERS: readonly KeyProviderDescriptor[] = [
  {
    id: "anthropic-api",
    label: "Claude",
    providerName: "Claude",
    dataRecipient: "Anthropic",
    iconSlug: "claude-code",
    provider: "anthropic",
    defaultModel: "claude-sonnet-4-6",
    featured: true,
    models: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
    secret: {
      env: "ANTHROPIC_API_KEY",
      label: "Anthropic API key",
      hint: "Create one in the Anthropic Console.",
      placeholder: "sk-ant-…",
      required: true,
    },
  },
  {
    id: "openai-api",
    label: "ChatGPT",
    providerName: "ChatGPT",
    dataRecipient: "OpenAI",
    iconSlug: "codex",
    provider: "openai",
    defaultModel: "gpt-5",
    featured: true,
    models: ["gpt-5", "gpt-5-mini", "gpt-5.4"],
    secret: {
      env: "OPENAI_API_KEY",
      label: "OpenAI API key",
      hint: "Create one in OpenAI platform settings.",
      placeholder: "sk-…",
      required: true,
    },
  },
  {
    id: "gemini-api",
    label: "Google Gemini",
    providerName: "Google Gemini",
    dataRecipient: "Google",
    iconSlug: "gemini-cli",
    provider: "gemini",
    defaultModel: "gemini-2.5-pro",
    featured: true,
    models: ["gemini-2.5-pro", "gemini-2.5-flash"],
    secret: {
      env: "GEMINI_API_KEY",
      label: "Google AI API key",
      hint: "Create one in Google AI Studio.",
      placeholder: "AIza…",
      required: true,
    },
  },
  {
    id: "kimi",
    label: "Kimi",
    providerName: "Kimi",
    dataRecipient: "Moonshot",
    provider: "monshoot",
    defaultModel: "kimi-k2.6",
    featured: false,
    models: ["kimi-k2.6"],
    secret: {
      env: "MOONSHOT_API_KEY",
      label: "Moonshot API key",
      hint: "Get a key from platform.moonshot.ai.",
      placeholder: "sk-…",
      required: true,
    },
  },
  {
    id: "glm",
    label: "GLM",
    providerName: "GLM",
    dataRecipient: "Z.ai",
    provider: "zai",
    defaultModel: "glm-5.2",
    featured: false,
    models: ["glm-5.2"],
    secret: {
      env: "Z_AI_API_KEY",
      label: "Z.ai API key",
      hint: "Get a key from z.ai.",
      placeholder: "1a2b3c….x9y8z7",
      required: true,
    },
  },
];

function modelSuggestionsForBackend(
  meta: MetaState | null | undefined,
  backendId: string,
  fallback: string[],
): string[] {
  const fromSpec = meta?.form.backends.find((b) => b.id === backendId)?.model_suggestions ?? [];
  return [...new Set([...fromSpec, ...fallback].filter(Boolean))];
}

function describeLlmBackend(
  backend: LlmBackend,
  detectedByCategory: ReadonlyMap<string, DetectedAccount>,
): {
  providerName: string;
  dataRecipient: string;
  iconSlug?: string;
  accountEmail?: string;
  accountPlan?: string;
  sourceLabel: string;
  usesSubscription: boolean;
  blurb: string;
} {
  const runtime = backend.runtime || "";
  const provider = (backend.provider || "").toLowerCase();
  const hasApiKeyEnv = Boolean(backend.api_key_env?.trim());
  const settingsPath = (backend.settings || "").trim();
  const hasCustomSettingsDir = Boolean(
    settingsPath && !/\/\.claude\/settings\.json$/i.test(settingsPath),
  );

  if (/claude/i.test(runtime)) {
    const usesApiKey = hasApiKeyEnv && !/oauth/i.test(backend.api_key_env ?? "");
    const detected =
      !usesApiKey && !hasCustomSettingsDir ? detectedByCategory.get("claude-code") : undefined;
    const sourceLabel = usesApiKey ? "Anthropic API key" : detected?.source || "Claude Code login";
    return {
      providerName: "Claude",
      dataRecipient: "Anthropic",
      iconSlug: "claude-code",
      accountEmail: detected?.email ?? undefined,
      accountPlan: detected?.plan ?? undefined,
      sourceLabel,
      usesSubscription: !usesApiKey,
      blurb: usesApiKey
        ? "Configured in ADI. Usage is billed to your Anthropic API account."
        : detected
          ? `Found through your ${sourceLabel}. Usage counts toward your plan limits.`
          : `Configured in ADI using your ${sourceLabel}. Usage counts toward your plan limits.`,
    };
  }

  if (/codex/i.test(runtime)) {
    const usesApiKey = hasApiKeyEnv;
    const detected = !usesApiKey ? detectedByCategory.get("codex") : undefined;
    const sourceLabel = usesApiKey ? "OpenAI API key" : detected?.source || "Codex login";
    return {
      providerName: "ChatGPT",
      dataRecipient: "OpenAI",
      iconSlug: "codex",
      accountEmail: detected?.email ?? undefined,
      accountPlan: detected?.plan ?? undefined,
      sourceLabel,
      usesSubscription: !usesApiKey,
      blurb: usesApiKey
        ? "Configured in ADI. Usage is billed to your OpenAI API account."
        : detected
          ? `Found through your ${sourceLabel}. Usage counts toward your plan limits.`
          : `Configured in ADI using your ${sourceLabel}. Usage counts toward your plan limits.`,
    };
  }

  if (/antigravity/i.test(runtime)) {
    const usesApiKey = hasApiKeyEnv;
    const sourceLabel = usesApiKey ? "Google AI API key" : "Antigravity login";
    return {
      providerName: "Google Gemini",
      dataRecipient: "Google",
      iconSlug: "antigravity",
      sourceLabel,
      usesSubscription: !usesApiKey,
      blurb: usesApiKey
        ? "Configured in ADI. Usage is billed to your Google AI account."
        : `Configured in ADI using your ${sourceLabel}. Usage counts toward your plan limits.`,
    };
  }

  const keyMatch = KNOWN_KEY_PROVIDERS.find((p) => p.provider === provider);
  if (keyMatch) {
    return {
      providerName: keyMatch.providerName,
      dataRecipient: keyMatch.dataRecipient,
      iconSlug: keyMatch.iconSlug,
      sourceLabel: `${keyMatch.dataRecipient} API key`,
      usesSubscription: false,
      blurb: `Configured in ADI. Usage is billed to your ${keyMatch.dataRecipient} API account.`,
    };
  }

  const fallbackName = backend.label?.trim() || backend.id;
  return {
    providerName: fallbackName,
    dataRecipient: "your chosen AI provider",
    sourceLabel: "ADI backend configuration",
    usesSubscription: false,
    blurb: "Configured in ADI. Usage counts toward this provider's limits or billing.",
  };
}

/**
 * Builds prioritized setup options:
 *   1. Already-configured accounts (`/api/llm/backends`)
 *   2. Detected local accounts (`/api/software` + `/api/meta` detected_accounts)
 *   3. Direct API key providers — mainstream 3 first (Claude, ChatGPT, Google Gemini), others behind "More"
 */
export function buildOnboardingOptions(params: {
  meta?: MetaState | null;
  software?: SoftwareState | null;
  llmBackends?: readonly LlmBackend[] | null;
  secrets?: readonly Secret[] | null;
}): OnboardingOption[] {
  const { meta, software, llmBackends, secrets } = params;
  const options: OnboardingOption[] = [];
  const availableBackends = new Set((meta?.form.backends ?? []).map((b) => b.id));
  const detectedCategories = new Set(
    (software?.installs ?? []).filter((i) => i.available).map((i) => i.category),
  );
  const detectedByCategory = new Map<string, DetectedAccount>();
  for (const acct of meta?.detected_accounts ?? []) {
    if (acct.category) detectedByCategory.set(acct.category, acct);
  }
  const storedGlobalSecrets = new Set((secrets ?? []).filter((s) => !s.project).map((s) => s.name));

  // 1. Existing configured accounts.
  for (const b of llmBackends ?? []) {
    if (!b.id) continue;
    const runtime = b.runtime || "";
    const rawLabel = b.label?.trim() || b.id;
    const cleanLabel = rawLabel.replace(/\s*\(local login\)\s*/i, "").trim() || rawLabel;
    const info = describeLlmBackend(b, detectedByCategory);
    options.push({
      id: `backend:${b.id}`,
      kind: "llm-backend",
      label: cleanLabel,
      providerName: info.providerName,
      dataRecipient: info.dataRecipient,
      iconSlug: info.iconSlug,
      accountEmail: info.accountEmail,
      accountPlan: info.accountPlan,
      sourceLabel: info.sourceLabel,
      usesSubscription: info.usesSubscription,
      blurb: info.blurb,
      backend: runtime,
      llmBackendId: b.id,
      arguments: {},
      secret: null,
      detected: true,
      featured: true,
      modelSuggestions: modelSuggestionsForBackend(meta, runtime, b.model ? [b.model] : []),
    });
  }

  // 2. Local account options (detected ones sort first).
  const cliOptions: OnboardingOption[] = [];
  for (const account of KNOWN_LOCAL_ACCOUNTS) {
    if (availableBackends.size > 0 && !availableBackends.has(account.backend)) continue;
    const detectedMeta = detectedByCategory.get(account.softwareCategory);
    const cliInstalled = detectedCategories.has(account.softwareCategory);
    const isDetected = cliInstalled || Boolean(detectedMeta);
    const serverPreset = meta?.form.presets?.find((p) => p.id === account.id);
    const sourceLabel = detectedMeta?.source || account.sourceLabel;
    cliOptions.push({
      id: account.id,
      kind: "cli",
      label: account.label,
      providerName: account.providerName,
      dataRecipient: account.dataRecipient,
      iconSlug: account.iconSlug,
      accountEmail: detectedMeta?.email ?? undefined,
      accountPlan: detectedMeta?.plan ?? undefined,
      sourceLabel,
      usesSubscription: true,
      cliInstalled,
      subscriptionSetup: account.subscriptionSetup,
      oauthTokenSecret: account.oauthTokenSecret ?? null,
      blurb: isDetected
        ? `Found through your ${sourceLabel}. Usage counts toward your plan limits.`
        : `Uses your ${account.subscriptionSetup.planSummary} via ${account.subscriptionSetup.toolName}. Usage counts toward your plan limits.`,
      backend: serverPreset?.backend || account.backend,
      arguments: { ...account.arguments, ...(serverPreset?.arguments ?? {}) },
      secret: account.secret,
      detected: isDetected,
      featured: true,
      modelSuggestions: modelSuggestionsForBackend(meta, account.backend, account.fallbackModels),
      autonomyField: account.autonomyField,
    });
  }
  cliOptions.sort((a, b) => Number(b.detected) - Number(a.detected));
  options.push(...cliOptions);

  // 3. Direct API key providers (providers with a saved key sort first).
  const apiOptions: OnboardingOption[] = [];
  const seenApiIds = new Set<string>();
  const seenProviders = new Set<string>();
  const hasAdiLoop = availableBackends.size === 0 || availableBackends.has("harness:adi");

  if (hasAdiLoop) {
    for (const api of KNOWN_KEY_PROVIDERS) {
      const serverPreset = meta?.form.presets?.find(
        (p) => !p.manual && (p.id === api.id || p.arguments?.provider === api.provider),
      );
      const id = serverPreset?.id ?? api.id;
      seenApiIds.add(id);
      seenProviders.add(api.provider);
      const secret = api.secret;
      const hasSavedKey = Boolean(storedGlobalSecrets.has(secret.env));
      apiOptions.push({
        id,
        kind: "api",
        label: api.label,
        providerName: api.providerName,
        dataRecipient: api.dataRecipient,
        iconSlug: api.iconSlug,
        sourceLabel: `${api.dataRecipient} API key`,
        usesSubscription: false,
        blurb: hasSavedKey
          ? `Using your saved ${api.dataRecipient} key. Usage is billed to your ${api.dataRecipient} API account.`
          : `Usage is billed to your ${api.dataRecipient} API account.`,
        backend: serverPreset?.backend || "harness:adi",
        arguments: {
          provider: api.provider,
          model: serverPreset?.arguments?.model || api.defaultModel,
          ...(serverPreset?.arguments ?? {}),
        },
        secret,
        detected: hasSavedKey,
        featured: api.featured || hasSavedKey,
        modelSuggestions: api.models,
      });
    }
  }

  // Merge any additional server-defined non-manual presets not already covered.
  for (const preset of meta?.form.presets ?? []) {
    if (preset.manual) continue;
    if (
      seenApiIds.has(preset.id) ||
      cliOptions.some((c) => c.id === preset.id) ||
      (preset.arguments?.provider && seenProviders.has(preset.arguments.provider))
    ) {
      continue;
    }
    const hasSavedKey = Boolean(preset.secret && storedGlobalSecrets.has(preset.secret.env));
    const isApi = Boolean(preset.secret?.required);
    apiOptions.push({
      id: preset.id,
      kind: isApi ? "api" : "cli",
      label: preset.label,
      providerName: preset.label,
      dataRecipient: preset.label,
      sourceLabel: isApi ? `${preset.label} API key` : `${preset.label} login`,
      usesSubscription: !isApi,
      blurb: preset.blurb,
      backend: preset.backend || "",
      arguments: { ...(preset.arguments ?? {}) },
      secret: preset.secret ?? null,
      detected: hasSavedKey,
      featured: hasSavedKey,
      modelSuggestions: modelSuggestionsForBackend(meta, preset.backend || "", []),
    });
  }

  apiOptions.sort(
    (a, b) => Number(b.detected) - Number(a.detected) || Number(b.featured) - Number(a.featured),
  );
  options.push(...apiOptions);

  return options;
}

/** Build the ordered account identity line parts: `[Provider/Label, email?, plan?]`, avoiding duplicates. */
export function formatAccountIdentityParts(option: OnboardingOption): string[] {
  const parts: string[] = [option.label];
  if (option.accountEmail) {
    parts.push(option.accountEmail);
  }
  if (option.accountPlan) {
    const planWord = option.accountPlan.replace(/\s+plan$/i, "").trim();
    const alreadyInLabel =
      planWord.length > 0 && new RegExp(`\\b${planWord}\\b`, "i").test(option.label);
    if (!alreadyInLabel) {
      parts.push(option.accountPlan);
    }
  }
  return parts;
}

export type ApiServerMode = "default" | "bedrock" | "vertex" | "custom";

export interface ApiServerConfig {
  mode: ApiServerMode;
  baseUrl: string;
  awsRegion: string;
  vertexProject: string;
  vertexRegion: string;
}

export const DEFAULT_API_SERVER_CONFIG: ApiServerConfig = {
  mode: "default",
  baseUrl: "",
  awsRegion: "",
  vertexProject: "",
  vertexRegion: "",
};

const API_SERVER_ENV_KEYS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "AWS_REGION",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "CLAUDE_CODE_USE_VERTEX",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLOUD_ML_REGION",
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "GEMINI_API_BASE",
] as const;

/** Infer API server settings from an existing agent's env / arguments when reconfiguring. */
export function readApiServerConfig(agent?: AgentDto | null): ApiServerConfig {
  const env = agent?.env ?? {};
  const argBaseUrl =
    typeof agent?.arguments?.base_url === "string" ? agent.arguments.base_url.trim() : "";

  if (env.CLAUDE_CODE_USE_BEDROCK === "1") {
    return {
      mode: "bedrock",
      baseUrl: env.ANTHROPIC_BEDROCK_BASE_URL?.trim() || argBaseUrl,
      awsRegion: env.AWS_REGION?.trim() || "",
      vertexProject: "",
      vertexRegion: "",
    };
  }
  if (env.CLAUDE_CODE_USE_VERTEX === "1") {
    return {
      mode: "vertex",
      baseUrl: argBaseUrl,
      awsRegion: "",
      vertexProject: env.ANTHROPIC_VERTEX_PROJECT_ID?.trim() || "",
      vertexRegion: env.CLOUD_ML_REGION?.trim() || "",
    };
  }
  const customUrl =
    argBaseUrl ||
    env.ANTHROPIC_BASE_URL?.trim() ||
    env.OPENAI_BASE_URL?.trim() ||
    env.GEMINI_API_BASE?.trim() ||
    "";
  if (customUrl) {
    return {
      mode: "custom",
      baseUrl: customUrl,
      awsRegion: "",
      vertexProject: "",
      vertexRegion: "",
    };
  }
  return { ...DEFAULT_API_SERVER_CONFIG };
}

/** Apply Step 2 API server settings (Default, Amazon Bedrock, Google Vertex AI, or Custom URL) to agent args + env. */
export function applyApiServerConfig(params: {
  backend: string;
  existingEnv?: Record<string, string>;
  args: Record<string, unknown>;
  config: ApiServerConfig;
}): { env: Record<string, string>; args: Record<string, unknown> } {
  const env: Record<string, string> = { ...(params.existingEnv ?? {}) };
  const args: Record<string, unknown> = { ...params.args };

  for (const key of API_SERVER_ENV_KEYS) {
    delete env[key];
  }
  delete args.base_url;

  const { mode } = params.config;
  const baseUrl = params.config.baseUrl.trim();
  const awsRegion = params.config.awsRegion.trim();
  const vertexProject = params.config.vertexProject.trim();
  const vertexRegion = params.config.vertexRegion.trim();
  const backend = params.backend.trim();

  if (mode === "default") {
    return { env, args };
  }

  if (mode === "bedrock") {
    if (/claude/i.test(backend)) {
      env.CLAUDE_CODE_USE_BEDROCK = "1";
      if (awsRegion) env.AWS_REGION = awsRegion;
      if (baseUrl) env.ANTHROPIC_BEDROCK_BASE_URL = baseUrl;
    } else if (backend === "harness:adi") {
      if (awsRegion) env.AWS_REGION = awsRegion;
      if (baseUrl) args.base_url = baseUrl;
    } else if (baseUrl) {
      env.OPENAI_BASE_URL = baseUrl;
    }
    return { env, args };
  }

  if (mode === "vertex") {
    if (/claude/i.test(backend)) {
      env.CLAUDE_CODE_USE_VERTEX = "1";
      if (vertexProject) env.ANTHROPIC_VERTEX_PROJECT_ID = vertexProject;
      if (vertexRegion) env.CLOUD_ML_REGION = vertexRegion;
    } else if (backend === "harness:adi") {
      if (vertexProject) env.ANTHROPIC_VERTEX_PROJECT_ID = vertexProject;
      if (vertexRegion) env.CLOUD_ML_REGION = vertexRegion;
      if (baseUrl) args.base_url = baseUrl;
    }
    return { env, args };
  }

  // mode === "custom"
  if (baseUrl) {
    if (backend === "harness:adi") {
      args.base_url = baseUrl;
    } else if (/claude/i.test(backend)) {
      env.ANTHROPIC_BASE_URL = baseUrl;
    } else if (/codex/i.test(backend)) {
      env.OPENAI_BASE_URL = baseUrl;
    } else if (/antigravity/i.test(backend)) {
      env.GEMINI_API_BASE = baseUrl;
    } else {
      args.base_url = baseUrl;
    }
  }

  return { env, args };
}

/** Truthful, provider-specific data-flow summary (never overclaims local-only processing). */
export function formatDataFlowNotice(
  option: OnboardingOption | null,
  apiServerMode: ApiServerMode = "default",
): string {
  const recipient =
    apiServerMode === "bedrock"
      ? "Amazon Bedrock"
      : apiServerMode === "vertex"
        ? "Google Vertex AI"
        : apiServerMode === "custom"
          ? "your configured API server"
          : (option?.dataRecipient ?? "your chosen AI provider");
  if (!option) {
    return `Your credentials stay on this computer. Prompts and the files agents use are sent to ${recipient}.`;
  }
  const credentialPart =
    option.kind === "api" || !option.usesSubscription
      ? "Your key stays encrypted on this computer."
      : "Your login stays on this computer.";
  return `${credentialPart} Prompts and the files agents use are sent to ${recipient}.`;
}

/** Specific, product-grounded heading and one-line explanation for the setup screen. */
export function onboardingHeading(params: {
  isCreating: boolean;
  targetName: string;
  hasReadyAccount: boolean;
  activeOption: OnboardingOption | null;
}): { title: string; subtitle: string } {
  const { isCreating, targetName, hasReadyAccount, activeOption } = params;
  if (!isCreating) {
    return {
      title: `Choose a provider for ${targetName}`,
      subtitle: "Existing chats, tools, and history stay intact.",
    };
  }
  if (hasReadyAccount && activeOption) {
    const title = activeOption.usesSubscription
      ? `Run ADI with your ${activeOption.providerName} account`
      : `Run ADI with ${activeOption.label}`;
    const subtitle = activeOption.usesSubscription
      ? "ADI agents will use this account to run tasks."
      : "ADI agents will use this provider to run tasks.";
    return { title, subtitle };
  }
  return {
    title: "Connect an AI provider to ADI",
    subtitle: "ADI agents will use this provider to run tasks.",
  };
}

/** Pick the smartest default option when creating a new agent (prefer ready-right-now options). */
export function pickDefaultOnboardingOption(options: readonly OnboardingOption[]): string {
  const firstBackend = options.find((o) => o.kind === "llm-backend");
  if (firstBackend) return firstBackend.id;
  const firstDetectedCli = options.find((o) => o.kind === "cli" && o.detected);
  if (firstDetectedCli) return firstDetectedCli.id;
  const firstSavedApi = options.find((o) => o.kind === "api" && o.detected);
  if (firstSavedApi) return firstSavedApi.id;
  const firstFeaturedApi = options.find((o) => o.kind === "api" && o.featured);
  if (firstFeaturedApi) return firstFeaturedApi.id;
  return options[0]?.id ?? "";
}

/** Match an existing agent cleanly to one of the smart onboarding options. */
export function matchOptionForAgent(
  options: readonly OnboardingOption[],
  agent: AgentDto,
): string | null {
  const firstChainId = agent.backends?.[0]?.backend;
  if (firstChainId) {
    const byChain = options.find(
      (o) => o.kind === "llm-backend" && o.llmBackendId === firstChainId,
    );
    if (byChain) return byChain.id;
  }

  const provider = typeof agent.arguments?.provider === "string" ? agent.arguments.provider : "";
  if (agent.backend === "harness:adi" && provider) {
    const byProvider = options.find((o) => o.kind === "api" && o.arguments.provider === provider);
    if (byProvider) return byProvider.id;
  }

  const byBackend = options.find((o) => o.kind === "cli" && o.backend === agent.backend);
  if (byBackend) return byBackend.id;

  if (/claude/i.test(agent.backend)) {
    const claude = options.find((o) => o.id === "claude-sdk");
    if (claude) return claude.id;
  }
  if (/codex/i.test(agent.backend)) {
    const codex = options.find((o) => o.id === "codex");
    if (codex) return codex.id;
  }
  if (/antigravity/i.test(agent.backend)) {
    const agy = options.find((o) => o.id === "antigravity");
    if (agy) return agy.id;
  }

  return null;
}

/** Legacy helper retained for compatibility with unit tests and callers. */
export function matchPresetForAgent(presets: readonly AgentSetupPreset[], agent: AgentDto): string {
  const args = agent.arguments ?? {};
  const matched = presets.find((preset) => {
    if (preset.manual) return false;
    if ((preset.backend ?? "") !== agent.backend) return false;
    const editableFields = new Set(preset.fields ?? []);
    return Object.entries(preset.arguments ?? {})
      .filter(([key]) => !editableFields.has(key))
      .every(([key, expected]) => args[key] === expected);
  });
  if (matched) return matched.id;
  return presets.find((p) => p.manual)?.id ?? presets[0]?.id ?? "";
}

/** Merge the server's default active tools with whatever the agent already has enabled. */
export function mergeMetaBinTools(meta?: MetaState | null, existing?: AgentDto | null): string[] {
  const set = new Set<string>(meta?.default_bin_tools ?? []);
  for (const id of existing?.bin_tools ?? meta?.agent?.bin_tools ?? []) {
    set.add(id);
  }
  return [...set].sort();
}

export function buildOnboardingSaveBody(params: {
  name: string;
  backend?: string | null;
  llmBackendId?: string | null;
  arguments: Record<string, unknown>;
  env?: Record<string, string>;
  systemPrompt: string;
  binTools: string[];
  secretEnv?: string | null;
  existing?: AgentDto | null;
}): SaveAgent {
  const args: Record<string, unknown> = {
    ...(params.existing?.arguments ?? {}),
    ...params.arguments,
  };
  if (params.systemPrompt.trim()) {
    args.system_prompt = params.systemPrompt;
  } else {
    delete args.system_prompt;
  }

  const secrets = [...(params.existing?.secrets ?? [])];
  if (params.secretEnv && !secrets.some((s) => s.name === params.secretEnv && !s.project)) {
    secrets.push({ name: params.secretEnv, project: null });
  }

  const backends: AgentBackendRow[] = params.llmBackendId
    ? [{ backend: params.llmBackendId }]
    : params.llmBackendId === null
      ? []
      : (params.existing?.backends ?? []);

  const backend = params.llmBackendId ? null : (params.backend ?? "").trim() || null;

  return {
    name: params.name,
    backend,
    arguments: args,
    tags: params.existing?.tags ?? [],
    starred: params.existing?.starred ?? true,
    project: params.existing?.project ?? "",
    avatar: params.existing?.avatar ?? "",
    bin_tools: params.binTools,
    mcp: params.existing?.mcp ?? [],
    prelude: params.existing?.prelude ?? [],
    knowledge: params.existing?.knowledge ?? [],
    memory: params.existing?.memory ?? false,
    dispatch: params.existing?.dispatch ?? false,
    can_spawn: (params.existing?.can_spawn ?? []).map((r) => r.rule),
    backends,
    secrets,
    path: params.existing?.path ?? [],
    env: params.env ?? params.existing?.env ?? {},
    unattended: params.existing?.unattended ?? false,
    pycode: params.existing?.pycode ?? false,
    tscode: params.existing?.tscode ?? false,
    code_only: params.existing?.code_only ?? "",
    adi_reports: params.existing?.adi_reports ?? "inherit",
    rename_from: null,
  };
}
