import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AgentTurn } from "../src/lib/app-chat";
import { stepOf } from "../src/lib/app-chat/wire";
import {
  activityStatus,
  agentLaunches,
  conversationHref,
  eventActionLabel,
  foldedActivityTitle,
  isVisibleEvent,
  parseWakeMessage,
  platformNote,
  startedAgents,
  toolArguments,
  toolCode,
  toolDisplayName,
  toolSummary,
  transcriptParts,
} from "../src/lib/app-chat-transcript";

function turn(values: Partial<AgentTurn>): AgentTurn {
  return {
    role: "assistant",
    text: "",
    seq: 80,
    at: 0,
    pending: false,
    queued: false,
    images: [],
    steps: [],
    ...values,
  };
}

describe("readable tool arguments", () => {
  it("unwraps strings and preserves actual command/edit newlines", () => {
    assert.deepEqual(
      toolArguments(JSON.stringify({ command: "git status\ngit diff", file_path: "src/chat.tsx" })),
      [
        { name: "command", value: "git status\ngit diff" },
        { name: "file_path", value: "src/chat.tsx" },
      ],
    );
  });

  it("describes structured values without JSON object syntax", () => {
    assert.deepEqual(
      toolArguments('{"options":{"cwd":"/work","quiet":true},"files":["one","two"]}'),
      [
        { name: "options", value: "cwd: /work\nquiet: true" },
        { name: "files", value: "one\ntwo" },
      ],
    );
  });

  it("keeps unknown plain inputs and unwraps JSON string inputs", () => {
    assert.deepEqual(toolArguments("plain command\nsecond line"), [
      { name: "Input", value: "plain command\nsecond line" },
    ]);
    assert.deepEqual(toolArguments('"string input"'), [{ name: "Input", value: "string input" }]);
    assert.deepEqual(toolArguments(""), []);
  });

  it("labels summaries with tool names while retaining the operation icon", () => {
    assert.deepEqual(toolSummary("Bash", '{"timeout":200,"command":"git status --short"}'), {
      title: "Bash",
      kind: "git",
    });
    assert.deepEqual(
      toolSummary("functions.exec_command", '{"cmd":"/bin/zsh -lc bun run check"}'),
      { title: "exec_command", kind: "terminal" },
    );
    assert.deepEqual(
      toolSummary("functions.apply_patch", '{"patch":"*** Update File: src/chat.tsx"}'),
      { title: "apply_patch", kind: "edit" },
    );
  });

  it("reads a Python or TypeScript cell as code, whatever namespace the tool arrives under", () => {
    assert.deepEqual(toolCode("PyCode"), { argument: "code", language: "py" });
    assert.deepEqual(toolCode("mcp__adi__PyCode"), { argument: "code", language: "py" });
    assert.deepEqual(toolCode("TsCode"), { argument: "code", language: "ts" });
    assert.deepEqual(toolCode("mcp__adi__TsCode"), { argument: "code", language: "ts" });
    assert.equal(toolCode("Bash"), null);
    assert.equal(toolCode("mcp__other__decode"), null);
    assert.equal(toolCode("constructor"), null);
    assert.deepEqual(toolSummary("mcp__adi__PyCode", '{"code":"sh(\'git status\')"}'), {
      title: "PyCode",
      kind: "code",
    });
    assert.deepEqual(toolSummary("mcp__adi__TsCode", '{"code":"await sh(\'git status\');"}'), {
      title: "TsCode",
      kind: "code",
    });
  });

  it("keeps unanswered distinct from a returned tool error", () => {
    assert.equal(activityStatus("unanswered"), "cancelled");
    assert.equal(activityStatus("error"), "error");
    assert.equal(activityStatus("running"), "running");
    assert.equal(activityStatus("ok"), "completed");
  });

  it("shows tool names without runtime namespace prefixes", () => {
    assert.equal(toolDisplayName("mcp__adi__Bash"), "Bash");
    assert.equal(toolDisplayName("functions.exec_command"), "exec_command");
    assert.equal(toolDisplayName("Read"), "Read");
    assert.deepEqual(toolSummary("mcp__adi__Read", '{"file_path":"src/chat.tsx"}'), {
      title: "Read",
      kind: "tool",
    });
  });
});

describe("agent conversation links", () => {
  it("requires an explicit CLI launch in a terminal tool", () => {
    const output = "Started agent reviewer as background process 123.\n  run:     run-local\n";
    const base = { kind: "tool" as const, status: "ok" as const, output };
    for (const command of [
      "adi agents run reviewer task",
      "adi-mono agents run reviewer task",
      "/work/.bin/adi-agents run reviewer task",
    ]) {
      assert.deepEqual(
        agentLaunches({ ...base, name: "Bash", input: JSON.stringify({ command }) }),
        [{ agent: "reviewer", runId: "run-local" }],
      );
      assert.deepEqual(
        agentLaunches({ ...base, name: "shell", input: `/bin/zsh -lc '${command}'` }),
        [{ agent: "reviewer", runId: "run-local" }],
      );
    }
    assert.deepEqual(
      agentLaunches({
        ...base,
        name: "functions.exec_command",
        input: '{"cmd":"adi-agents run reviewer task"}',
      }),
      [{ agent: "reviewer", runId: "run-local" }],
    );
  });

  it("finds a launch made from Python, as a command string or as a list of words", () => {
    const output = "Started agent reviewer as background process 123.\n  run:     run-local\n";
    const base = { kind: "tool" as const, status: "ok" as const, output, name: "mcp__adi__PyCode" };
    for (const code of [
      'sh("adi-mono agents run reviewer task")',
      "print(sh(['adi-mono', 'agents', 'run', 'reviewer', task]))",
      'sh(["adi-agents", "run", "reviewer"])',
    ]) {
      assert.deepEqual(agentLaunches({ ...base, input: JSON.stringify({ code }) }), [
        { agent: "reviewer", runId: "run-local" },
      ]);
    }
    assert.deepEqual(
      agentLaunches({
        ...base,
        input: JSON.stringify({ code: 'print(open("notes.txt").read())' }),
      }),
      [],
    );
    assert.deepEqual(
      agentLaunches({ ...base, input: JSON.stringify({ code: 'sh("adi-mono agents runs")' }) }),
      [],
    );
    for (const code of [
      'await sh("adi-mono agents run reviewer task");',
      "const started = await sh(['adi-mono', 'agents', 'run', 'reviewer', task]);",
    ]) {
      assert.deepEqual(
        agentLaunches({ ...base, name: "mcp__adi__TsCode", input: JSON.stringify({ code }) }),
        [{ agent: "reviewer", runId: "run-local" }],
      );
    }
  });

  it("keeps file output and unrelated shell output as ordinary tools", () => {
    const output = "Started agent reviewer as background process 123.\n  run:     run-local\n";
    const base = { kind: "tool" as const, status: "ok" as const, output };
    assert.deepEqual(
      agentLaunches({
        ...base,
        name: "Read",
        input: '{"file_path":"docs/adi-agents run example.txt"}',
      }),
      [],
    );
    assert.deepEqual(
      agentLaunches({
        ...base,
        name: "Read",
        input: '{"command":"adi-mono agents run reviewer task"}',
      }),
      [],
    );
    assert.deepEqual(
      agentLaunches({ ...base, name: "Bash", input: '{"command":"cat fixture.txt"}' }),
      [],
    );
    assert.deepEqual(
      agentLaunches({ ...base, name: "Bash", input: '{"command":"adi-agents runs"}' }),
      [],
    );
    assert.deepEqual(
      agentLaunches({
        ...base,
        status: "error",
        name: "Bash",
        input: '{"command":"adi-agents run reviewer task"}',
      }),
      [],
    );
  });

  it("reads the exact successful local and leased launch receipts", () => {
    assert.deepEqual(
      startedAgents(
        "Started agent reviewer as background process 123.\n  run:     run-local\n  command: example",
      ),
      [{ agent: "reviewer", runId: "run-local" }],
    );
    assert.deepEqual(
      startedAgents(
        "Started agent reviewer through its lease at http://app.adi.\r\n  run:     run-leased\r\n",
      ),
      [{ agent: "reviewer", runId: "run-leased" }],
    );
  });

  it("does not guess from a command, unrelated run line, or terminal-session receipt", () => {
    assert.deepEqual(startedAgents('adi-mono agents run reviewer "Check"'), []);
    assert.deepEqual(
      startedAgents(
        "Started agent reviewer as background process 123.\n  command: something\n  run: run-other",
      ),
      [],
    );
    assert.deepEqual(
      startedAgents("Started agent reviewer in session session-name.\n  run: unrelated"),
      [],
    );
    assert.deepEqual(
      startedAgents("echo Started agent reviewer as background process 123.\n  run: run-quoted"),
      [],
    );
  });

  it("keeps multiple launches and removes duplicate receipts", () => {
    const first = "Started agent reviewer as background process 123.\n  run: first";
    const second = "Started agent tester as background process 456.\n  run: second";
    assert.deepEqual(startedAgents([first, second, first].join("\n")), [
      { agent: "reviewer", runId: "first" },
      { agent: "tester", runId: "second" },
    ]);
  });

  it("encodes run identities in /chats/<runId> paths", () => {
    assert.equal(
      conversationHref({ agent: "reviewer & writer", runId: "run/one?x=y" }),
      "/chats/run%2Fone%3Fx%3Dy",
    );
  });
});

describe("transcript ordering", () => {
  it("preserves tools, interim messages, more activity, and final text in order", () => {
    const parts = transcriptParts(
      turn({
        text: "Final answer",
        steps: [
          { kind: "thinking", text: "Considering" },
          { kind: "tool", name: "Read", input: "file", output: "contents", status: "ok" },
          { kind: "message", text: "I found the source." },
          {
            kind: "calls",
            from: 3,
            to: 8,
            count: 5,
            tools: ["Edit"],
            preview: "src/chat.tsx",
            status: "ok",
          },
          { kind: "unknown" },
        ],
      }),
    );
    assert.deepEqual(
      parts.map((part) =>
        part.kind === "message"
          ? part.text
          : part.steps.map(({ step, index }) => [step.kind, index]),
      ),
      [
        [
          ["thinking", 0],
          ["tool", 1],
        ],
        "I found the source.",
        [["calls", 3]],
        "Final answer",
      ],
    );
  });

  it("keeps original indices and ignores blank or unknown messages", () => {
    const parts = transcriptParts(
      turn({
        text: "  ",
        steps: [
          { kind: "unknown" },
          { kind: "message", text: "\n" },
          { kind: "tool", name: "Read", input: "", output: "", status: "running" },
        ],
      }),
    );
    assert.equal(parts.length, 1);
    assert.equal(parts[0].key, "activity-2");
    assert.equal(parts[0].kind, "activity");
  });

  it("compacts all non-hidden events into one actions group by default and honors explicit visible overrides", () => {
    assert.equal(isVisibleEvent("agent.started"), false);
    assert.equal(isVisibleEvent("agent.created"), false);
    assert.equal(isVisibleEvent("task.created"), false);
    assert.equal(isVisibleEvent("task.completed"), false);
    assert.equal(isVisibleEvent("knowledge.created"), false);
    assert.equal(isVisibleEvent("knowledge.deleted"), false);
    assert.equal(isVisibleEvent("turn.started"), false);
    assert.equal(isVisibleEvent("await.registered"), false);
    assert.equal(isVisibleEvent("workflow.started"), false);

    assert.equal(
      eventActionLabel({ type: "await.registered", name: "Waiting on adi.agents.run.finished" }),
      "Waiting",
    );
    assert.equal(eventActionLabel({ type: "turn.started", name: "Turn started" }), "Turn started");
    assert.equal(
      eventActionLabel({ type: "agent.started", name: "Agent helper started" }),
      "Agent",
    );
    assert.equal(eventActionLabel({ type: "task.created", name: "Task T-1 created" }), "Task");
    assert.equal(
      eventActionLabel({ type: "knowledge.created", name: "Knowledge long note title" }),
      "Knowledge",
    );
    assert.equal(toolDisplayName("Turn started"), "Turn started");
    assert.equal(toolDisplayName("Waiting"), "Waiting");
    assert.equal(toolDisplayName("Agent"), "Agent");

    const parts = transcriptParts(
      turn({
        steps: [
          { kind: "tool", name: "mcp__adi__PyCode", input: "{}", output: "", status: "ok" },
          { kind: "event", name: "Agent helper stopped", type: "agent.stopped" },
          { kind: "event", name: "Agent helper updated", type: "agent.updated" },
          { kind: "event", name: "Waiting on build", type: "await.registered" },
          { kind: "event", name: "Agent reviewer started", type: "agent.started" },
          { kind: "tool", name: "Bash", input: "{}", output: "", status: "ok" },
          { kind: "event", name: "Task T-1 created", type: "task.created" },
          { kind: "event", name: "Knowledge note added", type: "knowledge.created" },
        ],
      }),
    );

    assert.deepEqual(
      parts.map((part) =>
        part.kind === "activity"
          ? ["activity", part.steps.map(({ step }) => step.kind)]
          : [part.kind, part.kind === "event" ? part.step.type : part.text],
      ),
      [["activity", ["tool", "event", "event", "tool", "event", "event"]]],
    );

    // Explicit visible rules still split runs into standalone event rows.
    const split = transcriptParts(
      turn({
        steps: [
          { kind: "tool", name: "Bash", input: "{}", output: "", status: "ok" },
          { kind: "event", name: "Agent reviewer started", type: "agent.started" },
          { kind: "tool", name: "Read", input: "{}", output: "", status: "ok" },
        ],
      }),
      (type) => (type === "agent.started" ? "visible" : "compacted"),
    );
    assert.deepEqual(
      split.map((part) => (part.kind === "event" ? part.step.type : part.kind)),
      ["activity", "agent.started", "activity"],
    );

    // Hidden tool calls are omitted from activity as well.
    const noTools = transcriptParts(
      turn({
        steps: [
          { kind: "tool", name: "Bash", input: "{}", output: "", status: "ok" },
          { kind: "event", name: "Agent reviewer started", type: "agent.started" },
        ],
      }),
      (type) => (type === "tool.call" ? "hidden" : "visible"),
    );
    assert.deepEqual(
      noTools.map((part) => (part.kind === "event" ? part.step.type : part.kind)),
      ["agent.started"],
    );
  });

  it("uses status_text as the collapsed actions header and falls back to count and tools", () => {
    assert.equal(
      foldedActivityTitle(
        { tools: ["mcp__adi__Bash", "thinking"], status_text: "Собираю adi-app" },
        15,
      ),
      "Собираю adi-app",
    );
    assert.equal(
      foldedActivityTitle({ tools: ["mcp__adi__Bash", "thinking"], status_text: "   " }, 15),
      "15 actions · Bash, thinking",
    );
    assert.equal(foldedActivityTitle({ tools: ["mcp__adi__Bash"] }, 1), "1 action · Bash");
    assert.deepEqual(
      stepOf({
        kind: "calls",
        from: 0,
        to: 3,
        count: 2,
        tools: ["Bash"],
        preview: "cargo build",
        status: "running",
        status_text: "  Собираю adi-app  ",
      }),
      {
        kind: "calls",
        from: 0,
        to: 3,
        count: 2,
        tools: ["Bash"],
        preview: "cargo build",
        status: "running",
        status_text: "Собираю adi-app",
      },
    );
  });
});

describe("compact platform notes", () => {
  it("parses an await-woken run.finished turn into a compact summary with structured details", () => {
    const payload = {
      agent: "bb-finding-assessor",
      run_id: "1795883447776-0000",
      terminal_reason: "completed",
      is_error: false,
      duration_ms: 2868656,
      active_ms: 469107,
      cost_micro_usd: 2084679,
      result_head: "Assessment filed.\n\n## Verdict — PARK",
    };
    const text = [
      "Woken by adi.agents.run.finished.",
      "",
      "What you asked to be told:",
      "",
      "Read its verdict and report back to the operator.",
      "",
      "The event's payload:",
      "",
      JSON.stringify(payload),
      "",
      "This await is spent. Register another one if you still need to be woken later.",
    ].join("\n");

    const note = platformNote(
      turn({
        role: "user",
        text,
        markers: [
          {
            kind: "await-woken",
            id: "w-1795883447-0001",
            cause: "event",
            event: "adi.agents.run.finished",
            check: false,
          },
        ],
      }),
      "node-a",
    );

    assert.ok(note);
    assert.equal(note.kind, "await-woken");
    assert.equal(note.label, "Woken by");
    assert.equal(note.code, "adi.agents.run.finished");
    assert.equal(note.qualifier, null);
    assert.equal(note.preview, "bb-finding-assessor completed");
    assert.equal(note.id, "w-1795883447-0001");
    assert.deepEqual(note.targetRef, {
      agent: "bb-finding-assessor",
      runId: "1795883447776-0000",
      source: "node-a",
    });
    assert.equal(note.runMeta, "completed · 47m 49s · $2.08");
    assert.equal(note.resultHead, "Assessment filed.\n\n## Verdict — PARK");
    assert.equal(note.wake?.note, "Read its verdict and report back to the operator.");
    assert.equal(note.wake?.explainHeadline, false);
    assert.equal(note.wake?.checkOutput, null);
  });

  it("summarizes timer, checked, expired, dead, and broken awaits", () => {
    const checked = platformNote(
      turn({
        role: "user",
        text: [
          "Your check passed.",
          "",
          "What you asked to be told:",
          "",
          "Verify deployment health",
          "",
          "What your check printed:",
          "",
          "HTTP 200 OK",
          "",
          "This await is spent. Register another one if you still need to be woken later.",
        ].join("\n"),
        markers: [{ kind: "await-woken", id: "a1", cause: "timer", event: "", check: true }],
      }),
    );
    assert.equal(checked?.label, "Woken by timer");
    assert.equal(checked?.qualifier, "check passed");
    assert.equal(checked?.preview, "Verify deployment health");
    assert.equal(checked?.wake?.checkOutput, "HTTP 200 OK");
    assert.equal(checked?.wake?.checkOutputLabel, "Check output");

    const broken = platformNote(
      turn({
        role: "user",
        text: [
          "Your check could not be run, 3 times in a row.",
          "",
          "What went wrong:",
          "",
          "sh: adi-mono: not found",
          "",
          "This await is spent. Register another one if you still need to be woken later.",
        ].join("\n"),
        markers: [{ kind: "await-woken", id: "a2", cause: "broken", event: "", check: false }],
      }),
    );
    assert.equal(broken?.label, "Await check failed");
    assert.equal(broken?.wake?.explainHeadline, true);
    assert.equal(broken?.wake?.checkOutputLabel, "What went wrong");
    assert.equal(broken?.wake?.checkOutput, "sh: adi-mono: not found");
  });

  it("summarizes ask-answered and goal-check turns and ignores ordinary user turns", () => {
    const answered = platformNote(
      turn({
        role: "user",
        text: "\nWhich label?\n> Compact\n",
        markers: [
          { kind: "ask-answered", id: "ask-7", by: "person" },
          { kind: "from", node: "laptop", user: "igor" },
        ],
      }),
    );
    assert.equal(answered?.kind, "ask-answered");
    assert.equal(answered?.label, "Question answered");
    assert.equal(answered?.qualifier, "laptop/igor");
    assert.equal(answered?.preview, "Compact");
    assert.equal(answered?.id, "ask-7");

    const goal = platformNote(
      turn({
        role: "user",
        text: "This conversation has fallen quiet with 2 open goals.",
        markers: [{ kind: "goal-check", open: 2 }],
      }),
    );
    assert.equal(goal?.kind, "goal-check");
    assert.equal(goal?.label, "Goal check");
    assert.equal(goal?.qualifier, "2 open");

    assert.equal(platformNote(turn({ role: "user", text: "Hello" })), null);
    assert.equal(
      platformNote(
        turn({ role: "user", text: "Hello", markers: [{ kind: "from", node: "a", user: "b" }] }),
      ),
      null,
    );
    assert.equal(parseWakeMessage("Just plain custom text"), null);
  });
});
