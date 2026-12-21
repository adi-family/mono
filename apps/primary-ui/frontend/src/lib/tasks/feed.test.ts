import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Agent } from "../app-chat";
import {
  buildTaskFeedItems,
  detectTrailingAtMention,
  filterMentionAgents,
  parseTaskAgentPrompt,
  promptReferencesEntity,
} from "./feed";

function makeAgent(name: string, extras: Partial<Agent> = {}): Agent {
  return {
    name,
    running: false,
    runnable: true,
    caps: { answerable: true },
    ...extras,
  };
}

describe("buildTaskFeedItems", () => {
  it("merges conversations and events chronologically and deduplicates message events", () => {
    const items = buildTaskFeedItems(
      [
        {
          agent: "coder",
          run_id: "run-1",
          title: "Investigate bug",
          preview: "Checking logs",
          turn_count: 3,
          last_activity: 2000,
          running: false,
        },
      ],
      [
        { kind: "created", what: "Task created", at: 1000 },
        {
          kind: "message",
          what: "Conversation with coder: Investigate bug",
          at: 2000,
          agent: "coder",
          run_id: "run-1",
        },
        { kind: "updated", what: "Task updated", at: 3000 },
      ],
      [
        {
          agent: "reviewer",
          run_id: "run-2",
          title: "Review PR",
          preview: "Starting review",
          turn_count: 1,
          last_activity: 4000 * 1000,
          running: true,
        },
      ],
    );

    assert.equal(items.length, 4);
    assert.equal(items[0].type, "conversation");
    assert.equal(items[0].conversation.run_id, "run-2");
    assert.equal(items[1].type, "event");
    assert.equal(items[2].type, "conversation");
    assert.equal(items[2].conversation.run_id, "run-1");
    assert.equal(items[3].type, "event");
  });
});

describe("@agent mention detection and prompt parsing", () => {
  const agents = [
    makeAgent("adi-agent"),
    makeAgent("agenta", { starred: true }),
    makeAgent("coder"),
    makeAgent("readonly", { runnable: false }),
  ];

  it("detects trailing @mention while ignoring @node inside [[adi:...]] tokens", () => {
    assert.deepEqual(detectTrailingAtMention("@age"), { start: 0, end: 4, query: "age" });
    assert.deepEqual(detectTrailingAtMention("ask @"), { start: 4, end: 5, query: "" });
    assert.equal(detectTrailingAtMention("[[adi:task:T-1@hetzner-nosh|Fix]]"), null);
    assert.deepEqual(detectTrailingAtMention("[[adi:task:T-1@hetzner-nosh|Fix]] @cod"), {
      start: 34,
      end: 38,
      query: "cod",
    });
  });

  it("supports caretOffset (selectionStart) for mid-string @mentions", () => {
    const text = "please ask @cod to review this";
    assert.deepEqual(detectTrailingAtMention(text, 15), {
      start: 11,
      end: 15,
      query: "cod",
    });
    // Mid-token caret extends end across the rest of the partial mention token.
    assert.deepEqual(detectTrailingAtMention("ask @coder now", 7), {
      start: 4,
      end: 10,
      query: "co",
    });
    // Caret inside [[adi:...@node]] must not trigger an agent mention.
    const withRef = "check [[adi:task:T-1@studio|Fix]] later";
    assert.equal(detectTrailingAtMention(withRef, 26), null);
  });

  it("distinguishes real entity references from plain words and prefix collisions", () => {
    assert.equal(promptReferencesEntity("check pulse status", { kind: "app", id: "pulse" }), false);
    assert.equal(
      promptReferencesEntity("[[adi:app:pulse|Pulse]] check status", { kind: "app", id: "pulse" }),
      true,
    );
    assert.equal(promptReferencesEntity("compare with T-420", { kind: "task", id: "T-42" }), false);
    assert.equal(
      promptReferencesEntity("compare with T-42 now", { kind: "task", id: "T-42" }),
      true,
    );
    assert.equal(
      promptReferencesEntity("see [[adi:task:T-42|Auth]]", { kind: "task", id: "T-42" }),
      true,
    );
    assert.equal(
      promptReferencesEntity("check global/ops/deploy-steps-v2", {
        kind: "knowledge",
        base: "global/ops",
        noteId: "deploy-steps",
      }),
      false,
    );
    assert.equal(
      promptReferencesEntity("check global/ops/deploy-steps now", {
        kind: "knowledge",
        base: "global/ops",
        noteId: "deploy-steps",
      }),
      true,
    );
  });

  it("sorts mention candidates by match prefix, task assignee, starred, then name", () => {
    const list = filterMentionAgents(agents, "", "coder");
    assert.deepEqual(
      list.map((a) => a.name),
      ["coder", "agenta", "adi-agent"],
    );
  });

  it("parses leading @agent prompts and strips the leading @mention", () => {
    const parsed = parseTaskAgentPrompt("@agenta what we can do?", agents, "coder");
    assert.deepEqual(parsed, {
      ok: true,
      agent: "agenta",
      prompt: "what we can do?",
      mentioned: true,
    });
  });

  it("supports inline @agent mentions and ignores @node inside adi refs", () => {
    const inline = parseTaskAgentPrompt("please ask @coder to check this", agents, "adi-agent");
    assert.deepEqual(inline, {
      ok: true,
      agent: "coder",
      prompt: "please ask @coder to check this",
      mentioned: true,
    });

    const withRemoteRef = parseTaskAgentPrompt(
      "check [[adi:task:T-1@hetzner-nosh|Fix]] now",
      agents,
      "adi-agent",
    );
    assert.deepEqual(withRemoteRef, {
      ok: true,
      agent: "adi-agent",
      prompt: "check [[adi:task:T-1@hetzner-nosh|Fix]] now",
      mentioned: false,
    });
  });

  it("reports unknown leading @agent mentions cleanly", () => {
    const unknown = parseTaskAgentPrompt("@missing hello", agents, "coder");
    assert.equal(unknown.ok, false);
    if (!unknown.ok) {
      assert.ok(unknown.error.includes("@missing"));
    }
  });
});
