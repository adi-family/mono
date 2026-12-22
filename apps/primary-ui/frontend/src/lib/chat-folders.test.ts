/// <reference types="node" />
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import type { ChatFolder } from "./app-chat";
import {
  computeFolderBadge,
  folderAgentItemKey,
  folderItemKeyFromSidebarKey,
  folderPinnedItemKey,
  folderRoomItemKey,
  folderUserItemKey,
  makeChatFolderId,
  matchesChatFolder,
  moveChatFolder,
  recommendedChatFolders,
  setItemInChatFolder,
  summarizeChatFolder,
  type ChatFolderMatchCandidate,
} from "./chat-folders";

function blankFolder(overrides: Partial<ChatFolder> = {}): ChatFolder {
  return {
    id: "work",
    name: "Work",
    include_types: [],
    include_sources: [],
    include_projects: [],
    include_items: [],
    exclude_items: [],
    order: [],
    ...overrides,
  };
}

describe("chat-folders", () => {
  const localAgent: ChatFolderMatchCandidate = {
    folderKey: folderAgentItemKey("adi-agent"),
    type: "agents",
    project: "adi-family",
    running: true,
  };
  const remoteAgent: ChatFolderMatchCandidate = {
    folderKey: folderAgentItemKey("builder", "hetzner"),
    type: "agents",
    source: "hetzner",
    project: "infra",
    needsAnswer: true,
  };
  const groupRoom: ChatFolderMatchCandidate = {
    folderKey: folderRoomItemKey("room-1"),
    type: "rooms",
    running: true,
  };
  const userItem: ChatFolderMatchCandidate = {
    folderKey: folderUserItemKey("alice"),
    type: "users",
  };
  const pinnedItem: ChatFolderMatchCandidate = {
    folderKey: folderPinnedItemKey({ agent: "adi-agent", runId: "r-1" }),
    type: "pinned",
    project: "adi-family",
    needsAnswer: true,
  };

  test("matches manual-only, type-based, source-based, and project-based folders", () => {
    const manual = blankFolder({ include_items: [groupRoom.folderKey] });
    assert.equal(matchesChatFolder(manual, groupRoom), true);
    assert.equal(matchesChatFolder(manual, localAgent), false);

    const agentsOnly = blankFolder({ include_types: ["agents"] });
    assert.equal(matchesChatFolder(agentsOnly, localAgent), true);
    assert.equal(matchesChatFolder(agentsOnly, remoteAgent), true);
    assert.equal(matchesChatFolder(agentsOnly, groupRoom), false);

    const hetznerOnly = blankFolder({ include_sources: ["hetzner"] });
    assert.equal(matchesChatFolder(hetznerOnly, remoteAgent), true);
    assert.equal(matchesChatFolder(hetznerOnly, localAgent), false);

    const localOnly = blankFolder({ include_sources: ["local"] });
    assert.equal(matchesChatFolder(localOnly, localAgent), true);
    assert.equal(matchesChatFolder(localOnly, remoteAgent), false);

    const projectOnly = blankFolder({ include_projects: ["adi-family"] });
    assert.equal(matchesChatFolder(projectOnly, localAgent), true);
    assert.equal(matchesChatFolder(projectOnly, pinnedItem), true);
    assert.equal(matchesChatFolder(projectOnly, remoteAgent), false);
    assert.equal(matchesChatFolder(projectOnly, groupRoom), false);
  });

  test("exclude_items always overrides both rules and include_items", () => {
    const folder = blankFolder({
      include_types: ["agents"],
      include_items: [localAgent.folderKey],
      exclude_items: [localAgent.folderKey],
    });
    assert.equal(matchesChatFolder(folder, localAgent), false);
    assert.equal(matchesChatFolder(folder, remoteAgent), true);
  });

  test("setItemInChatFolder toggles cleanly for both rule-matched and manual items", () => {
    const ruleFolder = blankFolder({ include_types: ["agents"] });
    const removed = setItemInChatFolder(ruleFolder, localAgent, false);
    assert.deepEqual(removed.exclude_items, [localAgent.folderKey]);
    assert.equal(matchesChatFolder(removed, localAgent), false);

    const restored = setItemInChatFolder(removed, localAgent, true);
    assert.deepEqual(restored.exclude_items, []);
    assert.deepEqual(restored.include_items, []);
    assert.equal(matchesChatFolder(restored, localAgent), true);

    const addedRoom = setItemInChatFolder(ruleFolder, groupRoom, true);
    assert.deepEqual(addedRoom.include_items, [groupRoom.folderKey]);
    assert.equal(matchesChatFolder(addedRoom, groupRoom), true);

    const removedRoom = setItemInChatFolder(addedRoom, groupRoom, false);
    assert.deepEqual(removedRoom.include_items, []);
    assert.deepEqual(removedRoom.exclude_items, []);
    assert.equal(matchesChatFolder(removedRoom, groupRoom), false);
  });

  test("computes live attention and running badge counts", () => {
    const folder = blankFolder({ include_types: ["agents", "rooms", "pinned"] });
    const badge = computeFolderBadge(folder, [
      localAgent,
      remoteAgent,
      groupRoom,
      userItem,
      pinnedItem,
    ]);
    assert.deepEqual(badge, {
      attentionCount: 2,
      runningCount: 2,
      totalCount: 4,
    });
  });

  test("converts sidebar drag keys into canonical folder item keys", () => {
    assert.equal(folderItemKeyFromSidebarKey(JSON.stringify(["", "adi-agent"])), "agent:adi-agent");
    assert.equal(
      folderItemKeyFromSidebarKey(JSON.stringify(["hetzner", "builder"])),
      "agent:hetzner:builder",
    );
    assert.equal(folderItemKeyFromSidebarKey("custom:room-1"), "custom:room-1");
    assert.equal(
      folderItemKeyFromSidebarKey('pinned:["","adi-agent","r-1"]'),
      'pinned:["","adi-agent","r-1"]',
    );
    assert.equal(folderItemKeyFromSidebarKey("not-a-key"), null);
  });

  test("generates unique ids, reorders folders, summarizes rules, and builds recommendations", () => {
    assert.equal(makeChatFolderId("Work", []), "work");
    assert.equal(makeChatFolderId("Work", ["work"]), "work-2");
    assert.equal(makeChatFolderId("All", []), "folder");

    const f1 = blankFolder({ id: "a", name: "A" });
    const f2 = blankFolder({ id: "b", name: "B" });
    const f3 = blankFolder({ id: "c", name: "C" });
    assert.deepEqual(
      moveChatFolder([f1, f2, f3], "b", -1).map((f) => f.id),
      ["b", "a", "c"],
    );
    assert.deepEqual(
      moveChatFolder([f1, f2, f3], "b", 1).map((f) => f.id),
      ["a", "c", "b"],
    );

    assert.equal(
      summarizeChatFolder(
        blankFolder({
          include_types: ["agents", "rooms"],
          include_sources: ["local"],
          include_items: ["user:alice"],
        }),
      ),
      "Agents, Custom chats · This machine · +1 chat",
    );

    const recs = recommendedChatFolders([blankFolder({ id: "agents", name: "Agents" })], {
      remoteNodes: ["hetzner"],
      projects: ["adi-family"],
    });
    assert.equal(
      recs.some((r) => r.folder.name === "Agents"),
      false,
    );
    assert.equal(
      recs.some((r) => r.folder.name === "Groups & People"),
      true,
    );
    assert.equal(
      recs.some((r) => r.folder.name === "hetzner"),
      true,
    );
    assert.equal(
      recs.some((r) => r.folder.name === "adi-family"),
      true,
    );
  });
});
