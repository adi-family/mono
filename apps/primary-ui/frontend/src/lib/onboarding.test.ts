import assert from "node:assert/strict";
import test from "node:test";

import type { AgentDto } from "./agents";
import {
  buildOnboardingSaveBody,
  matchPresetForAgent,
  mergeMetaBinTools,
  type AgentSetupPreset,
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

test("builds SaveAgent body attaching preset secret without duplicating", () => {
  const body = buildOnboardingSaveBody({
    name: "adi-agent",
    backend: "harness:adi",
    arguments: { provider: "anthropic" },
    systemPrompt: "Be helpful",
    binTools: ["foo"],
    secretEnv: "ANTHROPIC_API_KEY",
  });
  assert.equal(body.arguments.system_prompt, "Be helpful");
  assert.deepEqual(body.secrets, [{ name: "ANTHROPIC_API_KEY", project: null }]);
  assert.deepEqual(body.bin_tools, ["foo"]);
});
