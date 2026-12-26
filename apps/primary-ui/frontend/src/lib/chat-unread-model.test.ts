/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  agentUnreadFromStates,
  applyOptimisticAllRead,
  applyOptimisticConversationRead,
  applyOptimisticRoomRead,
  conversationUnreadFromStates,
  formatUnreadBadge,
  normalizeChatUnreadState,
  roomUnreadFromStates,
  totalUnreadFromStates,
  unreadMessagesAriaLabel,
  type ChatUnreadState,
} from "./chat-unread-model";

describe("chat-unread-model", () => {
  test("normalizes wire payloads and computes totals", () => {
    const state = normalizeChatUnreadState({
      initialized: true,
      rooms: { "cc-1": 3, "cc-zero": 0, "cc-neg": -2 },
      conversations: { "coder:r1": 2, "coder:r2": 1 },
      total: 999,
      server_now: 12345,
    });
    assert.deepEqual(state, {
      initialized: true,
      rooms: { "cc-1": 3 },
      conversations: { "coder:r1": 2, "coder:r2": 1 },
      total: 6,
      server_now: 12345,
    });
  });

  test("formats badge labels with 99+ cap and singular/plural aria text", () => {
    assert.equal(formatUnreadBadge(0), "");
    assert.equal(formatUnreadBadge(-1), "");
    assert.equal(formatUnreadBadge(1), "1");
    assert.equal(formatUnreadBadge(99), "99");
    assert.equal(formatUnreadBadge(100), "99+");
    assert.equal(unreadMessagesAriaLabel(1), "1 unread message");
    assert.equal(unreadMessagesAriaLabel(4), "4 unread messages");
  });

  test("looks up room, conversation, agent, and total unread counts across sources", () => {
    const states: Record<string, ChatUnreadState> = {
      "": {
        initialized: true,
        rooms: { "cc-1": 2 },
        conversations: { "coder:run-1": 1, "coder:run-2": 3, "helper:run-a": 4 },
        total: 10,
        server_now: 1000,
      },
      hetzner: {
        initialized: true,
        rooms: { "cc-remote": 5 },
        conversations: { "coder:run-9": 2 },
        total: 7,
        server_now: 2000,
      },
    };

    assert.equal(roomUnreadFromStates(states, "cc-1", undefined, 9), 2);
    assert.equal(roomUnreadFromStates(states, "cc-missing", undefined, 9), 0);
    // Falls back to summary unread count when a remote source has no `/api/chats/unread` state.
    assert.equal(roomUnreadFromStates(states, "cc-old", "legacy-node", 4), 4);
    assert.equal(conversationUnreadFromStates(states, "coder", "run-2"), 3);
    assert.equal(conversationUnreadFromStates(states, "coder", "run-9", "hetzner"), 2);
    assert.equal(agentUnreadFromStates(states, "coder"), 4);
    assert.equal(agentUnreadFromStates(states, "coder", "hetzner"), 2);
    assert.equal(totalUnreadFromStates(states), 17);
    assert.equal(
      totalUnreadFromStates(states, {
        includeConversation: (srcKey, agent) => srcKey === "hetzner" && agent === "coder",
      }),
      // rooms (2 + 5) + hetzner coder:run-9 (2)
      9,
    );
  });

  test("optimistically clears room, conversation, and scoped read counts", () => {
    const base: ChatUnreadState = {
      initialized: false,
      rooms: { "cc-1": 2, "cc-2": 1 },
      conversations: { "coder:r1": 3, "helper:r2": 1 },
      total: 7,
      server_now: 500,
    };

    const afterRoom = applyOptimisticRoomRead(base, "cc-1")!;
    assert.deepEqual(afterRoom.rooms, { "cc-2": 1 });
    assert.equal(afterRoom.total, 5);

    const afterConv = applyOptimisticConversationRead(afterRoom, "coder", "r1")!;
    assert.deepEqual(afterConv.conversations, { "helper:r2": 1 });
    assert.equal(afterConv.total, 2);

    const afterInit = applyOptimisticAllRead(base, "init_conversations")!;
    assert.equal(afterInit.initialized, true);
    assert.deepEqual(afterInit.conversations, {});
    assert.deepEqual(afterInit.rooms, { "cc-1": 2, "cc-2": 1 });
    assert.equal(afterInit.total, 3);

    const afterAll = applyOptimisticAllRead(base, "all")!;
    assert.equal(afterAll.initialized, true);
    assert.deepEqual(afterAll.rooms, {});
    assert.deepEqual(afterAll.conversations, {});
    assert.equal(afterAll.total, 0);
  });
});
