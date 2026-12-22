import assert from "node:assert/strict";
import test from "node:test";

import type { AgentDto } from "./agents";
import {
  applyApiServerConfig,
  buildOnboardingOptions,
  buildOnboardingSaveBody,
  DEFAULT_API_SERVER_CONFIG,
  formatAccountIdentityParts,
  formatDataFlowNotice,
  matchOptionForAgent,
  matchPresetForAgent,
  mergeMetaBinTools,
  onboardingHeading,
  pickDefaultOnboardingOption,
  readApiServerConfig,
  type AgentSetupPreset,
  type MetaState,
} from "./onboarding";

const presets: AgentSetupPreset[] = [
  {
    id: "claude-login",
    label: "Claude Login",
    blurb: "Uses CLI login",
    backend: "harness:claude-sdk",
    arguments: { model: "claude-sonnet-4-6" },
    fields: ["model"],
  },
  {
    id: "anthropic-key",
    label: "Anthropic API Key",
    blurb: "Direct API",
    backend: "harness:adi",
    arguments: { provider: "anthropic", model: "claude-sonnet-4-6" },
    fields: ["model"],
  },
  {
    id: "manual",
    label: "Manual",
    blurb: "All fields",
    manual: true,
  },
];

const sampleMeta: MetaState = {
  name: "adi-agent",
  default_prompt: "You are adi-agent.",
  default_bin_tools: ["sys-tasks"],
  form: {
    backends: [
      {
        id: "harness:claude-sdk",
        label: "Claude SDK",
        executor: "harness",
        model_suggestions: ["claude-sonnet-4-6", "claude-opus-4-6"],
      },
      {
        id: "process:codex",
        label: "Codex",
        executor: "process",
        model_suggestions: ["gpt-5.3-codex"],
      },
      {
        id: "process:antigravity",
        label: "Antigravity",
        executor: "process",
        model_suggestions: ["gemini-2.5-pro"],
      },
      {
        id: "harness:adi",
        label: "ADI loop",
        executor: "harness",
        model_suggestions: ["kimi-k2.6"],
      },
    ],
    fields: [],
    presets: [],
  },
};

test("matches preset by backend and pinned arguments", () => {
  const agent: AgentDto = {
    name: "adi-agent",
    backend: "harness:adi",
    executor: "harness",
    arguments: { provider: "anthropic", model: "claude-opus-4-6" },
    created_at: 0,
    updated_at: 0,
  };
  assert.equal(matchPresetForAgent(presets, agent), "anthropic-key");

  const other: AgentDto = {
    ...agent,
    arguments: { provider: "openai", model: "gpt-5" },
  };
  assert.equal(matchPresetForAgent(presets, other), "manual");
});

test("buildOnboardingOptions prioritizes existing LLM backends and detected local CLIs", () => {
  const options = buildOnboardingOptions({
    meta: sampleMeta,
    software: {
      categories: [],
      installs: [
        {
          id: "auto:codex",
          category: "codex",
          label: "Codex",
          path: "/opt/homebrew/bin/codex",
          source: "homebrew",
          origin: "detected",
          available: true,
          is_default: true,
        },
      ],
      scanned_at: 100,
    },
    llmBackends: [
      {
        id: "anthropic-main",
        label: "Claude Max",
        kind: "single",
        runtime: "harness:claude-sdk",
        model: "claude-sonnet-4-6",
        created_at: 0,
        updated_at: 0,
      },
    ],
    secrets: [{ name: "MOONSHOT_API_KEY", project: null, created_at: 0, updated_at: 0 }],
  });

  assert.equal(options[0]?.id, "backend:anthropic-main");
  assert.equal(options[0]?.kind, "llm-backend");
  assert.equal(pickDefaultOnboardingOption(options), "backend:anthropic-main");

  const cliOptions = options.filter((o) => o.kind === "cli");
  assert.equal(cliOptions[0]?.id, "codex", "detected Codex CLI sorts ahead of undetected CLIs");
  assert.equal(cliOptions[0]?.detected, true);

  const kimi = options.find((o) => o.id === "kimi");
  assert.equal(kimi?.detected, true, "API provider with saved secret is marked ready");
});

test("matchOptionForAgent resolves LLM backend chains, Codex, and API providers without manual dump", () => {
  const options = buildOnboardingOptions({
    meta: sampleMeta,
    llmBackends: [
      {
        id: "anthropic-main",
        label: "Claude Max",
        kind: "single",
        runtime: "harness:claude-sdk",
        model: "claude-sonnet-4-6",
        created_at: 0,
        updated_at: 0,
      },
    ],
  });

  const chainedAgent: AgentDto = {
    name: "adi-agent",
    backend: "harness:claude-sdk",
    executor: "harness",
    backends: [{ backend: "anthropic-main" }],
    created_at: 0,
    updated_at: 0,
  };
  assert.equal(matchOptionForAgent(options, chainedAgent), "backend:anthropic-main");

  const codexAgent: AgentDto = {
    name: "code-reviewer",
    backend: "process:codex",
    executor: "process",
    created_at: 0,
    updated_at: 0,
  };
  assert.equal(matchOptionForAgent(options, codexAgent), "codex");

  const apiAgent: AgentDto = {
    name: "kimi-helper",
    backend: "harness:adi",
    executor: "harness",
    arguments: { provider: "monshoot", model: "kimi-k2.6" },
    created_at: 0,
    updated_at: 0,
  };
  assert.equal(matchOptionForAgent(options, apiAgent), "kimi");
});

test("merges default and existing bin tools deduplicated and sorted", () => {
  const merged = mergeMetaBinTools(
    {
      name: "adi-agent",
      default_prompt: "",
      default_bin_tools: ["z-tool", "a-tool"],
      form: { backends: [], fields: [] },
    },
    {
      name: "adi-agent",
      backend: "harness:adi",
      executor: "harness",
      bin_tools: ["m-tool", "a-tool"],
      created_at: 0,
      updated_at: 0,
    },
  );
  assert.deepEqual(merged, ["a-tool", "m-tool", "z-tool"]);
});

test("builds SaveAgent body for both direct secret presets and existing LLM backends", () => {
  const apiBody = buildOnboardingSaveBody({
    name: "adi-agent",
    backend: "harness:adi",
    llmBackendId: null,
    arguments: { provider: "anthropic" },
    systemPrompt: "Be helpful",
    binTools: ["foo"],
    secretEnv: "ANTHROPIC_API_KEY",
  });
  assert.equal(apiBody.arguments.system_prompt, "Be helpful");
  assert.deepEqual(apiBody.secrets, [{ name: "ANTHROPIC_API_KEY", project: null }]);
  assert.deepEqual(apiBody.bin_tools, ["foo"]);
  assert.deepEqual(apiBody.backends, []);

  const chainedBody = buildOnboardingSaveBody({
    name: "adi-agent",
    llmBackendId: "anthropic-main",
    arguments: {},
    systemPrompt: "Be helpful",
    binTools: ["foo"],
  });
  assert.equal(chainedBody.backend, null);
  assert.deepEqual(chainedBody.backends, [{ backend: "anthropic-main" }]);
});

test("surfaces detected account identity, truthful provenance, and provider-specific data flow", () => {
  const options = buildOnboardingOptions({
    meta: {
      ...sampleMeta,
      detected_accounts: [
        {
          category: "claude-code",
          provider: "Anthropic",
          email: "ihor@example.com",
          plan: "Max plan",
          source: "Claude Code login",
        },
        {
          category: "codex",
          provider: "OpenAI",
          email: "ihor@withadi.dev",
          plan: "Plus plan",
          source: "Codex login",
        },
      ],
    },
    software: {
      categories: [],
      installs: [
        {
          id: "auto:claude",
          category: "claude-code",
          label: "Claude Code",
          path: "/Users/test/.local/bin/claude",
          source: "local",
          origin: "detected",
          available: true,
          is_default: true,
        },
      ],
      scanned_at: 100,
    },
  });

  const claude = options.find((o) => o.id === "claude-sdk")!;
  assert.deepEqual(formatAccountIdentityParts(claude), ["Claude", "ihor@example.com", "Max plan"]);
  assert.match(claude.blurb, /Found through your Claude Code login\./);
  assert.match(claude.blurb, /Usage counts toward your plan limits\./);
  assert.doesNotMatch(claude.blurb, /no extra fees/i);
  assert.equal(
    formatDataFlowNotice(claude),
    "Your login stays on this computer. Prompts and the files agents use are sent to Anthropic.",
  );

  const heading = onboardingHeading({
    isCreating: true,
    targetName: "adi-agent",
    hasReadyAccount: true,
    activeOption: claude,
  });
  assert.equal(heading.title, "Run ADI with your Claude account");
  assert.equal(heading.subtitle, "ADI agents will use this account to run tasks.");

  const openaiApi = options.find((o) => o.id === "openai-api")!;
  assert.equal(
    formatDataFlowNotice(openaiApi),
    "Your key stays encrypted on this computer. Prompts and the files agents use are sent to OpenAI.",
  );
  assert.match(openaiApi.blurb, /billed to your OpenAI API account/i);
});

test("avoids duplicating plan word when backend label already names the plan", () => {
  const options = buildOnboardingOptions({
    meta: {
      ...sampleMeta,
      detected_accounts: [
        {
          category: "claude-code",
          provider: "Anthropic",
          email: "ihor@example.com",
          plan: "Max plan",
          source: "Claude Code login",
        },
      ],
    },
    llmBackends: [
      {
        id: "anthropic-main",
        label: "Claude Max (local login)",
        kind: "single",
        runtime: "harness:claude-sdk",
        model: "claude-sonnet-4-6",
        created_at: 0,
        updated_at: 0,
      },
    ],
  });

  const backend = options.find((o) => o.id === "backend:anthropic-main")!;
  assert.deepEqual(formatAccountIdentityParts(backend), ["Claude Max", "ihor@example.com"]);
});

test("applyApiServerConfig and readApiServerConfig handle Bedrock, Vertex, Custom URL, and reset", () => {
  const bedrock = applyApiServerConfig({
    backend: "harness:claude-sdk",
    existingEnv: { KEEP_ME: "yes", ANTHROPIC_BASE_URL: "https://old.example" },
    args: { model: "claude-opus-4-6" },
    config: {
      ...DEFAULT_API_SERVER_CONFIG,
      mode: "bedrock",
      awsRegion: "us-west-2",
      baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
    },
  });
  assert.equal(bedrock.env.CLAUDE_CODE_USE_BEDROCK, "1");
  assert.equal(bedrock.env.AWS_REGION, "us-west-2");
  assert.equal(
    bedrock.env.ANTHROPIC_BEDROCK_BASE_URL,
    "https://bedrock-runtime.us-west-2.amazonaws.com",
  );
  assert.equal(bedrock.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(bedrock.env.KEEP_ME, "yes");

  const inferredBedrock = readApiServerConfig({
    name: "adi-agent",
    backend: "harness:claude-sdk",
    executor: "harness",
    env: bedrock.env,
    created_at: 0,
    updated_at: 0,
  });
  assert.equal(inferredBedrock.mode, "bedrock");
  assert.equal(inferredBedrock.awsRegion, "us-west-2");
  assert.equal(inferredBedrock.baseUrl, "https://bedrock-runtime.us-west-2.amazonaws.com");

  const customApi = applyApiServerConfig({
    backend: "harness:adi",
    args: { provider: "anthropic" },
    config: {
      ...DEFAULT_API_SERVER_CONFIG,
      mode: "custom",
      baseUrl: "http://localhost:11434/v1",
    },
  });
  assert.equal(customApi.args.base_url, "http://localhost:11434/v1");

  const reset = applyApiServerConfig({
    backend: "harness:claude-sdk",
    existingEnv: bedrock.env,
    args: { base_url: "http://localhost:11434/v1" },
    config: DEFAULT_API_SERVER_CONFIG,
  });
  assert.equal(reset.env.CLAUDE_CODE_USE_BEDROCK, undefined);
  assert.equal(reset.env.AWS_REGION, undefined);
  assert.equal(reset.args.base_url, undefined);
  assert.equal(reset.env.KEEP_ME, "yes");

  const claude = buildOnboardingOptions({ meta: sampleMeta }).find((o) => o.id === "claude-sdk")!;
  assert.match(formatDataFlowNotice(claude, "bedrock"), /sent to Amazon Bedrock\./);
  assert.match(formatDataFlowNotice(claude, "vertex"), /sent to Google Vertex AI\./);
  assert.match(formatDataFlowNotice(claude, "custom"), /sent to your configured API server\./);
});
