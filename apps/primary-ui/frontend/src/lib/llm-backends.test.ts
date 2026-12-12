/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ADI_HARNESS,
  BACKEND_SETUP_PRESETS,
  CLAUDE_CANONICAL_MODELS,
  CUSTOM_MODEL_SENTINEL,
  apiKeyEnvRole,
  applyBackendPreset,
  buildDialParams,
  cliModelSelectOptions,
  cloneDraft,
  declaredDials,
  deriveCredential,
  dialValue,
  draftOf,
  draftProblem,
  emptyDraft,
  fallbackFormSpec,
  fieldApplies,
  fieldsFor,
  filterBackends,
  formatTokens,
  inlineSecretToStore,
  isGroupBackend,
  llmBackendHref,
  llmBackendsKey,
  modelSuggestionsFor,
  moveMember,
  newLlmBackendHref,
  parseExtraDials,
  saveBody,
  sharedCredentialBackends,
  shortCredential,
  softwareCategoryForRuntime,
  softwareInstallChoices,
  sortBackends,
  splitDials,
  suggestUniqueId,
  sweepOptions,
  type AgentFormSpec,
  type LlmBackend,
} from "./llm-backends";

const sampleSpec: AgentFormSpec = {
  ...fallbackFormSpec,
  fields: [
    ...fallbackFormSpec.fields,
    {
      name: "effort",
      label: "Effort",
      type: "select",
      backend_ids: ["harness:claude-sdk", "process:claude"],
      providers: ["anthropic"],
      options: [
        { value: "", label: "— default —" },
        { value: "high", label: "high" },
      ],
      owner: "dial",
    },
    {
      name: "temperature",
      label: "Temperature",
      type: "number",
      providers: ["gemini", "ollama"],
      numeric: true,
      owner: "dial",
    },
    {
      name: "think",
      label: "Thinking",
      type: "checkbox",
      providers: ["ollama"],
      owner: "dial",
    },
    {
      name: "max_tokens",
      label: "Max output tokens",
      type: "number",
      backend_ids: [ADI_HARNESS],
      numeric: true,
      owner: "dial",
    },
    {
      name: "system_prompt",
      label: "System prompt",
      type: "textarea",
      owner: "agent",
    },
  ],
};

function makeBackend(overrides: Partial<LlmBackend>): LlmBackend {
  return {
    id: "anthropic",
    label: "",
    kind: "single",
    members: [],
    member_of: [],
    runtime: "harness:claude-sdk",
    model: "claude-opus-4-8",
    context_tokens: 200_000,
    settings: "~/.claude/settings.json",
    provider: "",
    base_url: "",
    api_key_env: "",
    params: {},
    limit_rules: [],
    probe: null,
    created_at: 1000,
    updated_at: 2000,
    credential: "settings:/Users/alice/.claude/settings.json",
    hold: null,
    used_by: [],
    replayable: true,
    ...overrides,
  };
}

test("query keys and URLs encode backend ids and creation options", () => {
  assert.deepEqual(llmBackendsKey(), ["settings-llm-backends", ""]);
  assert.deepEqual(llmBackendsKey("studio"), ["settings-llm-backends", "studio"]);
  assert.equal(llmBackendHref(), "/settings/llm-backends");
  assert.equal(llmBackendHref("claude-opus"), "/settings/llm-backends?backend=claude-opus");
  assert.equal(newLlmBackendHref(), "/settings/llm-backends?new=1");
  assert.equal(newLlmBackendHref({ kind: "group" }), "/settings/llm-backends?new=1&kind=group");
  assert.equal(
    newLlmBackendHref({ clone: "anthropic" }),
    "/settings/llm-backends?new=1&clone=anthropic",
  );
});

test("schema filtering matches runtimes, executors, and harness:adi providers", () => {
  assert.deepEqual(
    fieldsFor(sampleSpec, "credential", "harness:claude-sdk", "").map((f) => f.name),
    ["settings", "api_key_env"],
  );
  assert.deepEqual(
    fieldsFor(sampleSpec, "credential", ADI_HARNESS, "zai").map((f) => f.name),
    ["provider", "api_key_env", "base_url"],
  );
  assert.deepEqual(
    fieldsFor(sampleSpec, "credential", "process:codex", "").map((f) => f.name),
    [],
  );
  assert.deepEqual(
    fieldsFor(sampleSpec, "dial", ADI_HARNESS, "").map((f) => f.name),
    ["max_tokens"],
  );
  assert.deepEqual(
    fieldsFor(sampleSpec, "dial", ADI_HARNESS, "ollama").map((f) => f.name),
    ["temperature", "think", "max_tokens"],
  );
  assert.equal(fieldApplies(sampleSpec.fields[0], "", ""), false);
});

test("declaredDials and splitDials preserve scalar dials and complex JSON", () => {
  const declared = declaredDials(sampleSpec);
  assert.equal(declared.has("effort"), true);
  assert.equal(declared.has("settings"), false);
  assert.equal(declared.has("system_prompt"), false);

  const split = splitDials(
    { effort: "high", temperature: 0.7, think: true, stop: ["\n\n"], custom_flag: 1 },
    declared,
  );
  assert.deepEqual(split.dials, { effort: "high", temperature: "0.7", think: "true" });
  assert.deepEqual(JSON.parse(split.extraDials), { stop: ["\n\n"], custom_flag: 1 });
});

test("dialValue and parseExtraDials enforce types and reject non-object JSON", () => {
  assert.deepEqual(dialValue("number", "8192"), { ok: true, value: 8192 });
  assert.deepEqual(dialValue("number", "0.25"), { ok: true, value: 0.25 });
  assert.deepEqual(dialValue("number", "high"), { ok: false });
  assert.deepEqual(dialValue("checkbox", "true"), { ok: true, value: true });
  assert.deepEqual(dialValue("select", "high"), { ok: true, value: "high" });

  assert.deepEqual(parseExtraDials("   "), { ok: true, value: {} });
  assert.deepEqual(parseExtraDials('{"stop":["END"]}'), { ok: true, value: { stop: ["END"] } });
  assert.equal(parseExtraDials("[1, 2]").ok, false);
  assert.equal(parseExtraDials("{bad").ok, false);
});

test("presets prefill runtime, provider, credentials, limit rules, and unique id", () => {
  const kimi = BACKEND_SETUP_PRESETS.find((p) => p.id === "kimi")!;
  const draft = applyBackendPreset(emptyDraft, kimi, ["kimi", "kimi-2"], true);
  assert.equal(draft.id, "kimi-3");
  assert.equal(draft.runtime, ADI_HARNESS);
  assert.equal(draft.provider, "monshoot");
  assert.equal(draft.apiKeyEnv, "MOONSHOT_API_KEY");
  assert.equal(draft.model, "kimi-k2.6");
  assert.equal(draft.contextTokens, "256000");
  assert.equal(draft.rules.length, 3);

  const manualName = applyBackendPreset(
    { ...emptyDraft, id: "my-kimi", label: "Work Kimi" },
    kimi,
    ["kimi"],
    false,
  );
  assert.equal(manualName.id, "my-kimi");
  assert.equal(manualName.label, "Work Kimi");
});

test("suggestUniqueId sanitizes and deduplicates ids", () => {
  assert.equal(suggestUniqueId("Claude SDK", []), "claude-sdk");
  assert.equal(suggestUniqueId("claude-sdk", ["claude-sdk"]), "claude-sdk-2");
  assert.equal(suggestUniqueId("claude-sdk", ["claude-sdk", "claude-sdk-2"]), "claude-sdk-3");
});

test("modelSuggestionsFor tailors harness:adi suggestions to the chosen provider", () => {
  assert.equal(modelSuggestionsFor(sampleSpec, ADI_HARNESS, "zai").includes("glm-5.2"), true);
  assert.equal(
    modelSuggestionsFor(sampleSpec, ADI_HARNESS, "monshoot").includes("kimi-k2.6"),
    true,
  );
  assert.deepEqual(modelSuggestionsFor(sampleSpec, "harness:claude-sdk", ""), [
    "opus",
    "mythos",
    "haiku",
    "sonnet",
  ]);
});

test("saveBody strips unread credentials, empty limit rules, and sets rename_from", () => {
  const body = saveBody(
    {
      ...emptyDraft,
      id: "claude-main",
      label: "Claude Main",
      runtime: "harness:claude-sdk",
      model: "claude-opus-4-8",
      contextTokens: "200000",
      settings: "~/.claude/settings.json",
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      dials: { effort: "high" },
      rules: [
        {
          match: "(?i)usage limit",
          class: "quota",
          scope: "login",
          resume: "from_message",
          fixed: "4h",
        },
        { match: "   ", class: "rate", scope: "model", resume: "fixed", fixed: "5m" },
      ],
      probeOn: true,
      probeModel: "haiku",
      probePrompt: "ok",
    },
    sampleSpec,
    "anthropic",
  );

  assert.equal(body.id, "claude-main");
  assert.equal(body.rename_from, "anthropic");
  assert.equal(body.settings, "~/.claude/settings.json");
  assert.equal(body.provider, "");
  assert.equal(body.base_url, "");
  assert.equal(body.api_key_env, "CLAUDE_CODE_OAUTH_TOKEN");
  assert.deepEqual(body.params, { effort: "high" });
  assert.equal(body.limit_rules.length, 1);
  assert.deepEqual(body.probe, { model: "haiku", prompt: "ok" });

  // Even when a remote/older server's form spec only lists `harness:adi` for `api_key_env`,
  // `harness:claude-sdk` still preserves its selected OAuth token env.
  const olderSpec = {
    ...sampleSpec,
    fields: sampleSpec.fields.map((f) =>
      f.name === "api_key_env" ? { ...f, backend_ids: [ADI_HARNESS] } : f,
    ),
  };
  const bodyWithOlderSpec = saveBody(
    {
      ...emptyDraft,
      id: "claude-main",
      runtime: "harness:claude-sdk",
      apiKeyEnv: "CLAUDE_OAUTH_WORK",
    },
    olderSpec,
  );
  assert.equal(bodyWithOlderSpec.api_key_env, "CLAUDE_OAUTH_WORK");
});

test("api_key_env names a different secret on each runtime that reads it", () => {
  assert.equal(apiKeyEnvRole(ADI_HARNESS), "api-key");
  assert.equal(apiKeyEnvRole("harness:claude-sdk"), "oauth-token");
  assert.equal(apiKeyEnvRole("process:claude"), null);
  assert.equal(apiKeyEnvRole(""), null);
});

test("a pasted value is never stored over a secret that already exists", () => {
  const stored = new Set(["CLAUDE_CODE_OAUTH_TOKEN"]);
  assert.deepEqual(
    inlineSecretToStore({ apiKeyEnv: " NEW_TOKEN ", inlineApiKey: "sk-new" }, stored),
    { name: "NEW_TOKEN", value: "sk-new" },
  );
  // Typed under another name, then the picker moved onto a stored one: the paste field is hidden
  // by then, so the value must not follow the name.
  assert.equal(
    inlineSecretToStore({ apiKeyEnv: "CLAUDE_CODE_OAUTH_TOKEN", inlineApiKey: "sk-new" }, stored),
    undefined,
  );
  assert.equal(
    inlineSecretToStore({ apiKeyEnv: "NEW_TOKEN", inlineApiKey: "" }, stored),
    undefined,
  );
  assert.equal(inlineSecretToStore({ apiKeyEnv: "", inlineApiKey: "sk-new" }, stored), undefined);
});

test("group saveBody omits single-backend fields and preserves member order", () => {
  const body = saveBody(
    {
      ...emptyDraft,
      id: "coding-chain",
      label: "Coding failover",
      kind: "group",
      members: ["anthropic", "kimi"],
      runtime: "harness:claude-sdk",
      model: "opus",
    },
    sampleSpec,
  );
  assert.equal(body.kind, "group");
  assert.deepEqual(body.members, ["anthropic", "kimi"]);
  assert.equal(body.runtime, "");
  assert.equal(body.model, "");
  assert.deepEqual(body.params, {});
  assert.deepEqual(body.limit_rules, []);
  assert.equal(body.probe, null);
});

test("draftProblem catches missing name, duplicate id, missing runtime, bad dials, and self-cycle", () => {
  assert.match(draftProblem(emptyDraft, sampleSpec) ?? "", /name/i);
  assert.match(draftProblem({ ...emptyDraft, id: "../bad" }, sampleSpec) ?? "", /ASCII/i);
  assert.match(
    draftProblem({ ...emptyDraft, id: "anthropic", runtime: "harness:claude-sdk" }, sampleSpec, {
      existingIds: ["anthropic"],
    }) ?? "",
    /already exists/i,
  );
  assert.equal(
    draftProblem({ ...emptyDraft, id: "anthropic", runtime: "harness:claude-sdk" }, sampleSpec, {
      existingIds: ["anthropic"],
      editingId: "anthropic",
    }),
    null,
  );
  assert.match(draftProblem({ ...emptyDraft, id: "x" }, sampleSpec) ?? "", /runtime/i);
  assert.equal(
    draftProblem({ ...emptyDraft, id: "", runtime: "harness:claude-sdk" }, sampleSpec, {
      forTest: true,
    }),
    null,
  );
  assert.match(
    draftProblem({ ...emptyDraft, id: "g", kind: "group", members: [] }, sampleSpec) ?? "",
    /member/i,
  );
  assert.match(
    draftProblem({ ...emptyDraft, id: "g", kind: "group", members: ["g"] }, sampleSpec) ?? "",
    /itself/i,
  );
  assert.equal(
    buildDialParams({ dials: {}, extraDials: '{"api_key_env":"FOO"}' }, sampleSpec).ok,
    false,
  );
});

test("credential derivation and shared-login detection match existing backends", () => {
  const existing = [
    makeBackend({
      id: "anthropic",
      credential: "settings:/Users/alice/.claude/settings.json",
    }),
    makeBackend({
      id: "kimi",
      runtime: ADI_HARNESS,
      provider: "monshoot",
      api_key_env: "MOONSHOT_API_KEY",
      settings: "",
      credential: "monshoot|MOONSHOT_API_KEY",
    }),
  ];
  assert.equal(
    deriveCredential({
      kind: "single",
      runtime: "process:codex",
      settings: "",
      provider: "",
      baseUrl: "",
      apiKeyEnv: "",
    }),
    "runtime:process:codex",
  );
  const shared = sharedCredentialBackends(
    { ...emptyDraft, runtime: "harness:claude-sdk", settings: "~/.claude/settings.json" },
    existing,
  );
  assert.deepEqual(
    shared.map((b) => b.id),
    ["anthropic"],
  );
});

test("round-trip draftOf and cloneDraft keep fields intact", () => {
  const original = makeBackend({
    id: "zai",
    label: "GLM · Z.ai",
    runtime: ADI_HARNESS,
    provider: "zai",
    base_url: "https://api.z.ai/api/coding/paas/v4",
    api_key_env: "Z_AI_API_KEY",
    model: "glm-5.2",
    settings: "",
    params: { max_tokens: 8192 },
  });
  const draft = draftOf(original, sampleSpec);
  const body = saveBody(draft, sampleSpec, original.id);
  assert.equal(body.id, "zai");
  assert.equal(body.provider, "zai");
  assert.equal(body.base_url, "https://api.z.ai/api/coding/paas/v4");
  assert.equal(body.api_key_env, "Z_AI_API_KEY");
  assert.deepEqual(body.params, { max_tokens: 8192 });
  assert.equal(body.rename_from, undefined);

  const copy = cloneDraft(original, ["zai"], sampleSpec);
  assert.equal(copy.id, "zai-2");
  assert.equal(copy.label, "GLM · Z.ai (copy)");
});

test("sorting puts limited backends first, filtering matches words and kind, and helpers format", () => {
  const a = makeBackend({ id: "zeta", label: "Zeta", used_by: ["reviewer"] });
  const b = makeBackend({
    id: "alpha",
    label: "Alpha",
    hold: {
      credential: "runtime:process:codex",
      class: "quota",
      until: 9999,
      describe: "limited until 14:00 UTC",
    },
  });
  const g = makeBackend({ id: "fallback", kind: "group", members: ["alpha", "zeta"], runtime: "" });

  assert.deepEqual(
    sortBackends([a, b]).map((x) => x.id),
    ["alpha", "zeta"],
  );
  assert.equal(isGroupBackend(g), true);
  assert.equal(isGroupBackend(a), false);
  assert.deepEqual(
    filterBackends([a, b], "", "limited").map((x) => x.id),
    ["alpha"],
  );
  assert.deepEqual(
    filterBackends([a, b], "reviewer", "all").map((x) => x.id),
    ["zeta"],
  );

  assert.equal(formatTokens(0), "");
  assert.equal(formatTokens(200_000), "200k");
  assert.equal(formatTokens(1_000_000), "1.0M");
  assert.equal(shortCredential("short"), "short");
  assert.equal(
    shortCredential("/Users/alice/.config/claude/profiles/work/settings.json").startsWith("…"),
    true,
  );
  assert.equal(
    sweepOptions(300).some((o) => o.value === "0"),
    true,
  );
  assert.equal(
    sweepOptions(450).some((o) => o.value === "450"),
    true,
  );
  assert.deepEqual(moveMember(["a", "b", "c"], 0, 2), ["b", "c", "a"]);
  assert.deepEqual(moveMember(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
});

test("CLI runtimes map to Installed Software categories and build select choices cleanly", () => {
  assert.equal(softwareCategoryForRuntime("harness:claude-sdk")?.slug, "claude-code");
  assert.equal(softwareCategoryForRuntime("process:claude")?.slug, "claude-code");
  assert.equal(softwareCategoryForRuntime("pty:claude")?.slug, "claude-code");
  assert.equal(softwareCategoryForRuntime("process:codex")?.slug, "codex");
  assert.equal(softwareCategoryForRuntime("pty:codex")?.slug, "codex");
  assert.equal(softwareCategoryForRuntime("process:antigravity")?.slug, "antigravity");
  assert.equal(softwareCategoryForRuntime("pty:antigravity")?.slug, "antigravity");
  assert.equal(softwareCategoryForRuntime(ADI_HARNESS), null);

  const softwareState = {
    categories: [],
    installs: [
      {
        id: "auto:claude-code:local",
        category: "claude-code",
        label: "~/.local/bin",
        path: "/Users/alice/.local/bin/claude",
        source: "local",
        origin: "detected" as const,
        version: "2.1.4",
        available: true,
        is_default: true,
        args: [],
        env: {},
        version_args: ["--version"],
        notes: "",
      },
      {
        id: "manual:claude-code:work",
        category: "claude-code",
        label: "Work Claude",
        path: "/opt/work/bin/claude",
        source: "manual",
        origin: "manual" as const,
        version: "2.2.0",
        available: true,
        is_default: false,
        args: [],
        env: {},
        version_args: ["--version"],
        notes: "",
      },
    ],
    scanned_at: 1000,
  };

  const auto = softwareInstallChoices(softwareState, "claude-code", "");
  assert.equal(auto.options.length, 3);
  assert.match(auto.options[0].label, /^Auto — ~\/\.local\/bin · 2\.1\.4/);
  assert.equal(auto.effectiveInstall?.id, "auto:claude-code:local");
  assert.equal(auto.missingSelected, false);

  const explicit = softwareInstallChoices(softwareState, "claude-code", "manual:claude-code:work");
  assert.equal(explicit.effectiveInstall?.id, "manual:claude-code:work");
  assert.equal(explicit.missingSelected, false);

  const missing = softwareInstallChoices(softwareState, "claude-code", "manual:claude-code:gone");
  assert.equal(missing.missingSelected, true);
  assert.equal(missing.options.at(-1)?.value, "manual:claude-code:gone");

  // saveBody keeps `software` on CLI runtimes and clears it on `harness:adi`.
  const cliBody = saveBody(
    {
      ...emptyDraft,
      id: "claude-work",
      runtime: "harness:claude-sdk",
      model: "claude-opus-4-8",
      software: "manual:claude-code:work",
    },
    sampleSpec,
  );
  assert.equal(cliBody.software, "manual:claude-code:work");

  const apiBody = saveBody(
    {
      ...emptyDraft,
      id: "kimi",
      runtime: ADI_HARNESS,
      provider: "monshoot",
      software: "manual:claude-code:work",
    },
    sampleSpec,
  );
  assert.equal(apiBody.software, "");
});

test("Claude Code SDK preset defaults to opus (no separate Claude CLI preset) and cliModelSelectOptions merges live SDK models", () => {
  const claudeSdk = BACKEND_SETUP_PRESETS.find((p) => p.id === "claude-sdk")!;
  assert.equal(claudeSdk.model, "opus");
  assert.equal(
    BACKEND_SETUP_PRESETS.some((p) => p.id === "claude-cli"),
    false,
  );
  assert.deepEqual([...CLAUDE_CANONICAL_MODELS], ["opus", "mythos", "haiku", "sonnet"]);

  const fallback = cliModelSelectOptions(undefined, CLAUDE_CANONICAL_MODELS, "opus");
  assert.deepEqual(
    fallback.options.map((o) => o.value),
    ["opus", "mythos", "haiku", "sonnet", CUSTOM_MODEL_SENTINEL],
  );
  assert.equal(fallback.isCustom, false);

  const live = cliModelSelectOptions(
    [
      { id: "opus", label: "Opus 5.5", is_default: true },
      { id: "mythos", label: "Mythos 5.2" },
      { id: "haiku", label: "Haiku 5.5" },
      { id: "sonnet", label: "Sonnet 5.5" },
      { id: "fable", label: "Fable 5.2" },
    ],
    CLAUDE_CANONICAL_MODELS,
    "custom-internal-model",
  );
  assert.equal(live.options[0].label, "Opus 5.5 (opus) · Default");
  assert.equal(live.isCustom, true);
});
