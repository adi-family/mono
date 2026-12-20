import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Conversation } from "./app-chat";
import { buildKnowledgeNoteFeedItems, conversationMentionsKnowledgeNote } from "./knowledge-feed";

function makeConversation(
  runId: string,
  title: string,
  message: string,
  lastActivity = 2000,
): Conversation {
  return {
    agent: "coder",
    runId,
    title,
    message,
    running: false,
    lastActivity,
    answerable: true,
    interactive: false,
    starred: false,
    hidden: false,
  };
}

describe("knowledge note conversation matching & feed", () => {
  const note = {
    base: "global/ops",
    id: "deploy-steps",
    created_at: 1000,
    updated_at: 1500,
  };

  it("matches conversations referencing the note via [[adi:knowledge:...]], address, or URL", () => {
    assert.equal(
      conversationMentionsKnowledgeNote(
        makeConversation(
          "r1",
          "Summarize note",
          "[[adi:knowledge:global/ops/deploy-steps@studio|Deploy steps]]\n\nSummarize this",
        ),
        note,
      ),
      true,
    );
    assert.equal(
      conversationMentionsKnowledgeNote(
        makeConversation("r2", "Check global/ops/deploy-steps", "Please verify"),
        note,
      ),
      true,
    );
    assert.equal(
      conversationMentionsKnowledgeNote(
        makeConversation("r3", "Different note", "global/ops/deploy-steps-v2"),
        note,
      ),
      false,
    );
    assert.equal(
      conversationMentionsKnowledgeNote(makeConversation("r4", "Unrelated", "Fix login bug"), note),
      false,
    );
  });

  it("builds a chronological comment-style feed including optimistic starts", () => {
    const items = buildKnowledgeNoteFeedItems(
      note,
      [
        makeConversation(
          "r1",
          "Review checklist",
          "[[adi:knowledge:global/ops/deploy-steps|Deploy steps]]\n\nCheck steps",
          2000,
        ),
        makeConversation("r-other", "Other", "Unrelated"),
      ],
      [
        {
          agent: "reviewer",
          run_id: "r2",
          title: "Turn into runbook",
          preview: "Turn into runbook",
          turn_count: 1,
          last_activity: 3000 * 1000,
          running: true,
        },
      ],
    );

    assert.equal(items.length, 4);
    assert.equal(items[0].type, "event");
    assert.equal(items[1].type, "event");
    assert.equal(items[2].type, "conversation");
    assert.equal(items[2].conversation.run_id, "r1");
    assert.equal(items[3].type, "conversation");
    assert.equal(items[3].conversation.run_id, "r2");
  });
});
