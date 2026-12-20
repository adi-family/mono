import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  chatRouteRunId,
  customChatRouteId,
  isChatRoute,
  isCustomChatRoute,
} from "./app-chat-queries";
import {
  agentRunningKey,
  customChatHref,
  detectCustomChatAtMention,
  findDirectUserRoom,
  participantKey,
  participantMentionHandle,
  roomReplyRuleHint,
  type CustomChatParticipant,
  type CustomChatSummary,
} from "./custom-chats";

describe("custom chat routes", () => {
  it("keeps custom chat URLs on the chat route without colliding with runId", () => {
    assert.equal(isChatRoute("/chats/custom/cc-123"), true);
    assert.equal(isCustomChatRoute("/chats/custom/cc-123"), true);
    assert.equal(isCustomChatRoute("/chats/custom"), true);
    assert.equal(isCustomChatRoute("/chats/run-42"), false);
    assert.equal(customChatRouteId("/chats/custom/cc-123"), "cc-123");
    assert.equal(customChatRouteId("/chats/custom/cc-123/"), "cc-123");
    assert.equal(chatRouteRunId("/chats/custom/cc-123"), "");
    assert.equal(chatRouteRunId("/chats/custom"), "");
    assert.equal(chatRouteRunId("/chats/run-42"), "run-42");
    assert.equal(customChatRouteId("/chats/run-42"), "");
  });

  it("builds local and remote customChatHref links", () => {
    assert.equal(customChatHref("cc-abc"), "/chats/custom/cc-abc");
    assert.equal(customChatHref("cc-abc", "studio"), "/chats/custom/cc-abc?node=studio");
  });
});

describe("custom chat helpers", () => {
  it("matches a 1-on-1 room with that user only", () => {
    const rooms: CustomChatSummary[] = [
      {
        id: "cc-group",
        title: "Group",
        participants: [
          { kind: "user", id: "alice", label: "Alice" },
          { kind: "agent", id: "adi-agent", label: "ADI" },
        ],
        message_count: 1,
        running_agents: [],
        created_at: 1,
        updated_at: 2,
      },
      {
        id: "cc-dm-alice",
        title: "Alice",
        participants: [{ kind: "user", id: "alice", label: "Alice" }],
        message_count: 0,
        running_agents: [],
        created_at: 1,
        updated_at: 1,
      },
    ];
    assert.equal(findDirectUserRoom(rooms, "alice")?.id, "cc-dm-alice");
    assert.equal(findDirectUserRoom(rooms, "bob"), undefined);
  });

  it("explains 0, 1, and multi-agent reply rules", () => {
    const alice: CustomChatParticipant = { kind: "user", id: "alice", label: "Alice" };
    const planner: CustomChatParticipant = { kind: "agent", id: "planner", label: "Planner" };
    const reviewer: CustomChatParticipant = { kind: "agent", id: "reviewer", label: "Reviewer" };

    assert.match(roomReplyRuleHint([alice]), /saved to this room/);
    assert.match(roomReplyRuleHint([alice, planner]), /@planner replies automatically/);
    assert.match(roomReplyRuleHint([alice, planner, reviewer]), /@node:agent.*@all/);
  });

  it("distinguishes agent vs user and source in participantKey", () => {
    assert.notEqual(
      participantKey({ kind: "agent", id: "Alice" }),
      participantKey({ kind: "user", id: "Alice" }),
    );
    assert.notEqual(
      participantKey({ kind: "agent", id: "planner", source: "a" }),
      participantKey({ kind: "agent", id: "planner", source: "b" }),
    );
  });

  it("disambiguates cross-machine agent handles and detects @node:agent mentions", () => {
    const localAdi: CustomChatParticipant = { kind: "agent", id: "adi-agent", label: "ADI Local" };
    const remoteAdi: CustomChatParticipant = {
      kind: "agent",
      id: "adi-agent",
      label: "ADI NOSH",
      source: "hetzner-nosh",
    };
    const uniqueRemote: CustomChatParticipant = {
      kind: "agent",
      id: "ihor-base",
      label: "Ihor NOSH",
      source: "hetzner-nosh",
    };
    const room = [localAdi, remoteAdi, uniqueRemote];
    assert.equal(participantMentionHandle(localAdi, room), "adi-agent");
    assert.equal(participantMentionHandle(remoteAdi, room), "hetzner-nosh:adi-agent");
    assert.equal(participantMentionHandle(uniqueRemote, room), "ihor-base");
    assert.equal(agentRunningKey("adi-agent", "hetzner-nosh"), "hetzner-nosh:adi-agent");
    assert.equal(agentRunningKey("adi-agent"), "adi-agent");

    assert.deepEqual(detectCustomChatAtMention("hey @hetzner-nosh:adi"), {
      start: 4,
      end: 21,
      query: "hetzner-nosh:adi",
    });
    assert.equal(detectCustomChatAtMention("see [[adi:task:T-1@hetzner-nosh|Task]]"), null);
  });
});
