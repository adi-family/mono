import type { AgentDto, AgentFormSpec, SaveAgent } from "./agents";
import { settingsRequest } from "./settings-api";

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

export interface MetaState {
  name: string;
  default_prompt: string;
  default_bin_tools?: string[];
  agent?: AgentDto | null;
  form: MetaFormSpec;
}

export interface RuntimeGuide {
  question: string;
  note: string;
  options: ReadonlyArray<{ id: string; how: string }>;
}

export const RUNTIME_GUIDES: readonly RuntimeGuide[] = [
  {
    question: "I have a Claude subscription (Pro / Max), or the Claude CLI already logged in",
    note: "Uses your existing Claude login — no API key needed.",
    options: [
      { id: "pty:claude", how: "Claude Code in a live terminal session" },
      { id: "harness:claude-sdk", how: "Claude SDK, headless, on the same login" },
    ],
  },
  {
    question: "I have a ChatGPT / Codex subscription",
    note: "Uses your Codex login.",
    options: [{ id: "pty:codex", how: "Codex CLI in a live terminal session" }],
  },
  {
    question: "I have Google Antigravity (`agy`) logged in",
    note: "Uses your existing Google Antigravity login — no API key needed.",
    options: [
      {
        id: "process:antigravity",
        how: "Google Antigravity CLI, headless, with resumable threads",
      },
      { id: "pty:antigravity", how: "Google Antigravity CLI in a live terminal session" },
    ],
  },
  {
    question: "I have an Anthropic API key",
    note: "Talks to the Claude API directly with your key — no CLI login required.",
    options: [{ id: "harness:adi", how: "ADI agent loop on the Anthropic provider" }],
  },
  {
    question: "I have another provider's API key (OpenAI, Gemini, Kimi, GLM, …)",
    note: "ADI's built-in agent loop speaks to many providers with your key.",
    options: [{ id: "harness:adi", how: "ADI agent loop" }],
  },
];

export const metaKey = (source?: string) => ["meta-state", source ?? ""] as const;

export const loadMeta =
  (source?: string) =>
  ({ signal }: { signal: AbortSignal }) =>
    settingsRequest<MetaState>(source, "/meta", undefined, signal);

/** Match an existing agent to the preset whose backend and pinned arguments match it, else manual. */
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
  backend: string;
  arguments: Record<string, unknown>;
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

  return {
    name: params.name,
    backend: params.backend,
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
    backends: params.existing?.backends ?? [],
    secrets,
    path: params.existing?.path ?? [],
    env: params.existing?.env ?? {},
    unattended: params.existing?.unattended ?? false,
    pycode: params.existing?.pycode ?? false,
    tscode: params.existing?.tscode ?? false,
    code_only: params.existing?.code_only ?? "",
    adi_reports: params.existing?.adi_reports ?? "inherit",
    rename_from: null,
  };
}
