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
  isOwnCustomChatMessage,
  participantKey,
  participantMentionHandle,
  removeSavedCustomChat,
  roomReplyRuleHint,
  type CustomChatParticipant,
  type CustomChatSummary,
} from "./custom-chats";
import { mergeReorderedSubset } from "../components/chat-sidebar/useAgentDrag";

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

  it("disambiguates cross-machine agent handles (including @local:<name>) and detects caret-aware mentions", () => {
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
    assert.equal(participantMentionHandle(localAdi, room), "local:adi-agent");
    assert.equal(participantMentionHandle(remoteAdi, room), "hetzner-nosh:adi-agent");
    assert.equal(participantMentionHandle(uniqueRemote, room), "ihor-base");
    assert.equal(participantMentionHandle(localAdi, [localAdi, uniqueRemote]), "adi-agent");
    assert.equal(agentRunningKey("adi-agent", "hetzner-nosh"), "hetzner-nosh:adi-agent");
    assert.equal(agentRunningKey("adi-agent"), "adi-agent");

    assert.deepEqual(detectCustomChatAtMention("hey @hetzner-nosh:adi"), {
      start: 4,
      end: 21,
      query: "hetzner-nosh:adi",
    });
    assert.deepEqual(detectCustomChatAtMention("hey @local:ad please review", 13), {
      start: 4,
      end: 13,
      query: "local:ad",
    });
    assert.equal(detectCustomChatAtMention("see [[adi:task:T-1@hetzner-nosh|Task]]"), null);
  });

  it("identifies own messages for local and remote hub viewers", () => {
    assert.equal(
      isOwnCustomChatMessage(
        { sender_kind: "user", sender_id: "local" },
        { viewerId: "local", source: undefined, askingUser: null },
      ),
      true,
    );
    assert.equal(
      isOwnCustomChatMessage(
        { sender_kind: "user", sender_id: "alice-laptop" },
        { viewerId: "alice-laptop", source: "studio", askingUser: "alice" },
      ),
      true,
    );
    assert.equal(
      isOwnCustomChatMessage(
        { sender_kind: "user", sender_id: "local" },
        { viewerId: "alice-laptop", source: "studio", askingUser: "alice" },
      ),
      false,
    );
    assert.equal(
      isOwnCustomChatMessage(
        { sender_kind: "agent", sender_id: "local" },
        { viewerId: "local", source: undefined, askingUser: null },
      ),
      false,
    );
  });

  it("preserves agent-mode interleaving when reordering custom and pinned chat subsets", () => {
    const full = ['["","a"]', "custom:1", '["","b"]', 'pinned:["","a","r1"]', '["","c"]'];
    assert.deepEqual(mergeReorderedSubset(full, ['pinned:["","a","r1"]', "custom:1"]), [
      '["","a"]',
      'pinned:["","a","r1"]',
      '["","b"]',
      "custom:1",
      '["","c"]',
    ]);
    // Brand-new pinned chat dragged into first position stays grouped without flattening agents.
    assert.deepEqual(
      mergeReorderedSubset(full, ['pinned:["","b","r2"]', 'pinned:["","a","r1"]', "custom:1"]),
      [
        '["","a"]',
        'pinned:["","b","r2"]',
        'pinned:["","a","r1"]',
        '["","b"]',
        "custom:1",
        '["","c"]',
      ],
    );
  });

  it("removes deleted room entries from saved storage", () => {
    const backing = new Map<string, string>();
    const storage = {
      get length() {
        return backing.size;
      },
      clear: () => backing.clear(),
      getItem: (k: string) => backing.get(k) ?? null,
      key: (i: number) => Array.from(backing.keys())[i] ?? null,
      removeItem: (k: string) => {
        backing.delete(k);
      },
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
    } satisfies Storage;
    storage.setItem("adi.custom-chats.room.v1::cc-gone", '{"savedAt":1,"payload":{}}');
    storage.setItem("adi.custom-chats.room.v1:studio:cc-gone", '{"savedAt":1,"payload":{}}');
    removeSavedCustomChat("cc-gone", undefined, storage);
    assert.equal(storage.getItem("adi.custom-chats.room.v1::cc-gone"), null);
    assert.notEqual(storage.getItem("adi.custom-chats.room.v1:studio:cc-gone"), null);
    removeSavedCustomChat("cc-gone", "studio", storage);
    assert.equal(storage.getItem("adi.custom-chats.room.v1:studio:cc-gone"), null);
  });
});
