import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  buildToolCallInput,
  closeAgentGoal,
  deriveSimStopReason,
  loadAgentGoals,
  loadAgentPrompts,
  loadRunTokens,
  peekPtyAgent,
  repeatShapeLabel,
  reviewAgentRun,
  sendPtyAgentKeys,
  setAgentGoal,
  simulateAgent,
  simulatePrompt,
  simulateReply,
  simulateTurn,
  stopPtyAgent,
  tokenSharePercent,
  tokenSourceLabel,
  type AgentSimTool,
} from "./agent-tools";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockFetch(responseBody: unknown) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return calls;
}

test("simulator API functions send exact Rust wire shapes locally and over remote source", async () => {
  const simState = {
    name: "coder",
    run_id: "run-1",
    prompt: "System prompt",
    tokens: [{ id: 1, text: "System", special: false }],
    sections: [{ label: "instructions", from: 0, to: 1 }],
    encoding: "o200k_base",
    tools: [],
    turns: [],
    stop_reason: "",
    running: true,
  };

  let calls = mockFetch(simState);
  const started = await simulateAgent("coder", "hello world");
  assert.equal(started.run_id, "run-1");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/agents/simulate"));
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(calls[0].body, { name: "coder", message: "hello world" });

  calls = mockFetch(simState);
  await simulatePrompt("coder", "run-1", "studio");
  assert.ok(calls[0].url.endsWith("/node/studio/api/agents/simulate/prompt"));
  assert.deepEqual(calls[0].body, { name: "coder", run_id: "run-1" });

  calls = mockFetch({ results: [{ name: "Bash", output: "ok", ok: true }], state: simState });
  const turn = await simulateTurn("coder", "run-1", [
    { kind: "text", text: "Checking" },
    { kind: "call", name: "Bash", input: { command: "ls" } },
  ]);
  assert.equal(turn.results[0].ok, true);
  assert.ok(calls[0].url.endsWith("/agents/simulate/turn"));
  assert.deepEqual(calls[0].body, {
    name: "coder",
    run_id: "run-1",
    blocks: [
      { kind: "text", text: "Checking" },
      { kind: "call", name: "Bash", input: { command: "ls" } },
    ],
  });

  calls = mockFetch(simState);
  await simulateReply("coder", "run-1", "continue");
  assert.ok(calls[0].url.endsWith("/agents/simulate/reply"));
  assert.deepEqual(calls[0].body, {
    name: "coder",
    run_id: "run-1",
    message: "continue",
    attachments: [],
    mode: "regular",
  });
});

test("goals, review, tokens, prompts, and PTY API functions match exact Rust endpoints and payloads", async () => {
  let calls = mockFetch({ goals: [] });
  await loadAgentGoals("coder", "run-9");
  assert.ok(calls[0].url.endsWith("/agents/goals"));
  assert.deepEqual(calls[0].body, { name: "coder", run_id: "run-9" });

  calls = mockFetch({ goals: [] });
  await setAgentGoal("coder", "run-9", "Ship feature", { goal: "g-1", source: "hetzner" });
  assert.ok(calls[0].url.endsWith("/node/hetzner/api/agents/goal/set"));
  assert.deepEqual(calls[0].body, {
    name: "coder",
    run_id: "run-9",
    text: "Ship feature",
    goal: "g-1",
  });

  calls = mockFetch({ goals: [] });
  await closeAgentGoal("g-1", "met", { note: "All tests pass" });
  assert.ok(calls[0].url.endsWith("/agents/goal/close"));
  assert.deepEqual(calls[0].body, {
    goal: "g-1",
    as_: "met",
    note: "All tests pass",
  });

  calls = mockFetch({
    reviewer: "adi-agent",
    run_id: "rev-1",
    dossier: "/tmp/dossier.md",
    reviewed: { name: "coder", run_id: "run-9" },
  });
  const rev = await reviewAgentRun("coder", "run-9");
  assert.equal(rev.reviewer, "adi-agent");
  assert.ok(calls[0].url.endsWith("/agents/run/review"));
  assert.deepEqual(calls[0].body, { name: "coder", run_id: "run-9" });

  calls = mockFetch({
    reviewer: "sec-reviewer",
    run_id: "rev-2",
    dossier: "/tmp/dossier2.md",
    reviewed: { name: "coder", run_id: "run-9" },
  });
  await reviewAgentRun("coder", "run-9", {
    reviewer: " sec-reviewer ",
    focus: " Focus on tool failures ",
  });
  assert.deepEqual(calls[0].body, {
    name: "coder",
    run_id: "run-9",
    reviewer: "sec-reviewer",
    focus: "Focus on tool failures",
  });

  calls = mockFetch({
    name: "coder",
    run_id: "run-9",
    encoding: "o200k_base",
    total: 1000,
    by_source: [],
    repeats: [],
    wasted: 0,
    near_duplicates: [],
  });
  const tok = await loadRunTokens("coder", "run-9");
  assert.equal(tok.total, 1000);
  assert.ok(calls[0].url.endsWith("/agents/run/tokens"));
  assert.deepEqual(calls[0].body, { name: "coder", run_id: "run-9" });

  calls = mockFetch({ prompts: [{ text: "fix bug", at: 1700000000000, times: 2 }] });
  const prompts = await loadAgentPrompts("coder", { limit: 25 });
  assert.equal(prompts.prompts.length, 1);
  assert.ok(calls[0].url.endsWith("/agents/prompts"));
  assert.deepEqual(calls[0].body, { name: "coder", limit: 25 });

  calls = mockFetch({
    name: "shell",
    running: true,
    output: "$ ",
    turns: [],
    total_turns: 0,
    awaits: [],
    caps: {},
    cwd: "",
    run_id: "",
    answerable: false,
    interactive: true,
  });
  await peekPtyAgent("shell");
  assert.ok(calls[0].url.endsWith("/agents/peek"));
  assert.deepEqual(calls[0].body, { name: "shell" });

  calls = mockFetch({
    name: "shell",
    running: true,
    output: "$ ls",
    turns: [],
    total_turns: 0,
    awaits: [],
    caps: {},
    cwd: "",
    run_id: "",
    answerable: false,
    interactive: true,
  });
  await sendPtyAgentKeys("shell", "ls", "Enter");
  assert.ok(calls[0].url.endsWith("/agents/send-keys"));
  assert.deepEqual(calls[0].body, { name: "shell", text: "ls", key: "Enter" });

  calls = mockFetch({ agents: [], form: { backends: [], fields: [] } });
  await stopPtyAgent("shell");
  assert.ok(calls[0].url.endsWith("/agents/stop"));
  assert.deepEqual(calls[0].body, { name: "shell" });
});

test("buildToolCallInput handles all 5 simulator field kinds matching Rust simulate.rs", () => {
  const tool: AgentSimTool = {
    name: "RunTask",
    description: "Runs a task",
    fields: [
      { name: "path", kind: "line", required: true },
      { name: "note", kind: "text", required: false },
      { name: "retries", kind: "number", required: false },
      { name: "bad_num", kind: "number", required: false },
      { name: "tags", kind: "list", required: false },
      { name: "targets", kind: "list", required: true },
      { name: "force", kind: "flag", required: false },
      { name: "dry_run", kind: "flag", required: false },
    ],
  };

  assert.deepEqual(
    buildToolCallInput(tool, {
      path: "",
      note: "   ",
      retries: "3",
      bad_num: "abc",
      tags: " alpha \n\n beta ",
      targets: "",
      force: true,
      dry_run: false,
    }),
    {
      path: "",
      retries: 3,
      bad_num: "abc",
      tags: ["alpha", "beta"],
      targets: [],
      force: true,
    },
  );
});

test("deriveSimStopReason and token formatting helpers", () => {
  assert.equal(deriveSimStopReason([]), null);
  assert.equal(deriveSimStopReason([{ kind: "text", text: "Done." }]), "end_turn");
  assert.equal(
    deriveSimStopReason([
      { kind: "text", text: "Checking" },
      { kind: "call", name: "Read", input: { path: "a.ts" } },
    ]),
    "tool_use",
  );

  assert.equal(tokenSourceLabel("tool_output"), "Tool output");
  assert.equal(repeatShapeLabel("phrase"), "text");
  assert.equal(tokenSharePercent(250, 1000), 25);
  assert.equal(tokenSharePercent(10, 0), 0);
});
