import assert from "node:assert/strict";
import { test } from "node:test";

import {
  agentDraftOf,
  agentDraftProblem,
  agentHref,
  agentIsMine,
  agentModelSummary,
  agentStatus,
  agentVisibleInFilter,
  buildAgentArguments,
  effectiveRuntime,
  emptyAgentDraft,
  filterAgents,
  formatEnvVars,
  hasToolToken,
  moveItem,
  newAgentHref,
  parseEnvVars,
  parseLines,
  parseTags,
  saveAgentBody,
  toggleToolToken,
  type AgentDto,
  type AgentFormSpec,
  type LlmBackend,
} from "./agents";

const sampleSpec: AgentFormSpec = {
  backends: [
    { id: "harness:claude-sdk", label: "Claude Code SDK", executor: "harness" },
    { id: "harness:adi", label: "ADI Harness", executor: "harness" },
    { id: "process:codex", label: "Codex CLI", executor: "process" },
  ],
  fields: [
    { name: "name", label: "Name", type: "text", required: true },
    { name: "backend", label: "Backend", type: "select" },
    { name: "model", label: "Model", type: "model_picker", owner: "dial" },
    {
      name: "permission_mode",
      label: "Permission mode",
      type: "select",
      backend_ids: ["harness:claude-sdk"],
      options: [
        { value: "default", label: "Default" },
        { value: "bypassPermissions", label: "Bypass" },
      ],
    },
    {
      name: "max_turns",
      label: "Max turns",
      type: "number",
      numeric: true,
      executors: ["harness"],
    },
    {
      name: "tools",
      label: "Allowed tools",
      type: "tool_picker",
      options: [
        { value: "Bash", label: "Bash" },
        { value: "Read", label: "Read" },
      ],
    },
    { name: "system_prompt", label: "System prompt", type: "textarea" },
  ],
};

const sampleLlmBackends: LlmBackend[] = [
  {
    id: "claude-work",
    label: "Claude Work",
    kind: "single",
    runtime: "harness:claude-sdk",
    model: "claude-sonnet-4-6",
    created_at: 1,
    updated_at: 1,
  },
  {
    id: "primary-group",
    label: "Primary",
    kind: "group",
    members: ["claude-work"],
    created_at: 1,
    updated_at: 1,
  },
];

function makeAgent(overrides: Partial<AgentDto> = {}): AgentDto {
  return {
    name: "solver",
    backend: "harness:claude-sdk",
    executor: "harness",
    created_at: 1700000000,
    updated_at: 1700000100,
    ...overrides,
  };
}

test("agentHref and newAgentHref format canonical settings URLs", () => {
  assert.equal(agentHref(), "/settings/agents");
  assert.equal(agentHref("adi-agent"), "/settings/agents?agent=adi-agent");
  assert.equal(newAgentHref, "/settings/agents?new=1");
});

test("agentIsMine and agentVisibleInFilter mirror server ownership rules", () => {
  assert.equal(agentIsMine({ created_by: "" }), true);
  assert.equal(agentIsMine({ created_by: "human" }), true);
  assert.equal(agentIsMine({ created_by: "human:alice" }), true);
  assert.equal(agentIsMine({ created_by: "automation" }), false);
  assert.equal(agentIsMine({ created_by: "agent:planner" }), false);

  assert.equal(
    agentVisibleInFilter({ created_by: "agent:planner", starred: false }, "mine"),
    false,
  );
  assert.equal(agentVisibleInFilter({ created_by: "agent:planner", starred: true }, "mine"), true);
  assert.equal(agentVisibleInFilter({ created_by: "agent:planner", starred: false }, "all"), true);
});

test("filterAgents sorts running first, then starred, then alphabetical, and filters by query/project", () => {
  const agents = [
    makeAgent({ name: "zeta", project: "p1" }),
    makeAgent({ name: "alpha", starred: true, project: "p1" }),
    makeAgent({ name: "runner", running: true, project: null }),
    makeAgent({ name: "auto-bot", created_by: "automation", project: "p2" }),
  ];

  assert.deepEqual(
    filterAgents(agents, "", "mine", "").map((a) => a.name),
    ["runner", "alpha", "zeta"],
  );
  assert.deepEqual(
    filterAgents(agents, "", "all", "").map((a) => a.name),
    ["runner", "alpha", "auto-bot", "zeta"],
  );
  assert.deepEqual(
    filterAgents(agents, "", "all", "__global__").map((a) => a.name),
    ["runner"],
  );
  assert.deepEqual(
    filterAgents(agents, "alp", "all", "p1").map((a) => a.name),
    ["alpha"],
  );
});

test("agentModelSummary resolves chained backend models and overrides", () => {
  const chained = makeAgent({
    backends: [
      { backend: "claude-work", overrides: { model: "claude-opus-4-6" } },
      { backend: "primary-group" },
    ],
  });
  assert.deepEqual(agentModelSummary(chained, sampleLlmBackends), {
    primary: "claude-opus-4-6",
    fallbackCount: 1,
    chained: true,
  });

  const chainedDefault = makeAgent({
    backends: [{ backend: "claude-work" }],
  });
  assert.deepEqual(agentModelSummary(chainedDefault, sampleLlmBackends), {
    primary: "claude-sonnet-4-6",
    fallbackCount: 0,
    chained: true,
  });

  const legacy = makeAgent({
    arguments: { model: "gpt-5" },
  });
  assert.deepEqual(agentModelSummary(legacy, sampleLlmBackends), {
    primary: "gpt-5",
    fallbackCount: 0,
    chained: false,
  });
});

test("agentStatus distinguishes running, waiting, and idle", () => {
  assert.equal(agentStatus(makeAgent({ running: true })).tone, "running");
  assert.equal(agentStatus(makeAgent({ state: "waiting" })).tone, "waiting");
  assert.equal(agentStatus(makeAgent()).tone, "idle");
});

test("parseEnvVars, formatEnvVars, parseLines, and parseTags round-trip cleanly", () => {
  const parsed = parseEnvVars("FOO=bar\n# comment\nBAR=baz=1\nINVALID\n");
  assert.deepEqual(parsed, { FOO: "bar", BAR: "baz=1" });
  assert.equal(formatEnvVars(parsed), "BAR=baz=1\nFOO=bar");
  assert.deepEqual(parseLines("  /usr/local/bin \n\n ~/.cargo/bin "), [
    "/usr/local/bin",
    "~/.cargo/bin",
  ]);
  assert.deepEqual(parseTags("ops, prod, , backend "), ["ops", "prod", "backend"]);
});

test("effectiveRuntime resolves through backend chain and group members", () => {
  assert.equal(
    effectiveRuntime(
      { backend: "process:codex", backends: [{ backend: "primary-group" }] },
      sampleLlmBackends,
    ),
    "harness:claude-sdk",
  );
  assert.equal(
    effectiveRuntime({ backend: "process:codex", backends: [] }, sampleLlmBackends),
    "process:codex",
  );
});

test("agentDraftOf and saveAgentBody preserve unknown arguments and handle renames", () => {
  const agent = makeAgent({
    name: "old-name",
    project: "proj-a",
    tags: ["t1", "t2"],
    starred: true,
    unattended: true,
    pycode: true,
    backends: [{ backend: "claude-work", overrides: { model: "opus", empty: "" } }],
    arguments: {
      system_prompt: "  Keep indentation  ",
      tools: "Bash Read",
      permission_mode: "bypassPermissions",
      max_turns: 12,
      custom_nested: { keep: true },
    },
    can_spawn: [{ rule: "helper-*", matches: 2 }],
    env: { NODE_ENV: "production" },
    path: ["~/.bun/bin"],
    prelude: ["git status"],
  });

  const draft = agentDraftOf(agent);
  draft.name = "new-name";
  draft.argumentValues.max_turns = "20";

  assert.equal(agentDraftProblem(draft), null);
  const body = saveAgentBody(draft, sampleSpec, sampleLlmBackends, "old-name");

  assert.equal(body.name, "new-name");
  assert.equal(body.rename_from, "old-name");
  assert.equal(body.backend, null);
  assert.deepEqual(body.backends, [{ backend: "claude-work", overrides: { model: "opus" } }]);
  assert.deepEqual(body.can_spawn, ["helper-*"]);
  assert.deepEqual(body.arguments, {
    custom_nested: { keep: true },
    system_prompt: "  Keep indentation  ",
    tools: "Bash Read",
    permission_mode: "bypassPermissions",
    max_turns: 20,
  });
});

test("buildAgentArguments drops backend-specific fields that no longer apply", () => {
  const draft = emptyAgentDraft(sampleSpec);
  draft.name = "codex-agent";
  draft.backend = "process:codex";
  draft.argumentValues = {
    permission_mode: "bypassPermissions",
    max_turns: "5",
    tools: "Bash",
  };
  const args = buildAgentArguments(draft, sampleSpec, "process:codex");
  assert.equal(args.permission_mode, undefined);
  assert.equal(args.max_turns, undefined);
  assert.equal(args.tools, "Bash");
});

test("moveItem and tool token helpers behave predictably", () => {
  assert.deepEqual(moveItem(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
  assert.deepEqual(moveItem(["a", "b"], 0, 5), ["a", "b"]);

  assert.equal(hasToolToken("Bash Read Edit", "Read"), true);
  assert.equal(toggleToolToken("Bash Read", "Edit"), "Bash Read Edit");
  assert.equal(toggleToolToken("Bash Read Edit", "Read"), "Bash Edit");
});
