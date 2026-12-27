import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  chatRouteRunId,
  customChatRouteId,
  isChatRoute,
  isCustomChatRoute,
} from "./app-chat-queries";
import { AppChatError } from "./app-chat/types";
import {
  agentRunningKey,
  customChatDisplayTitle,
  customChatHref,
  detectCustomChatAtMention,
  findDirectUserRoom,
  formatAttachmentsPreview,
  isOwnCustomChatMessage,
  isUnsupportedCustomChatsError,
  normalizeParticipantsForHub,
  participantKey,
  participantMentionHandle,
  removeSavedCustomChat,
  resolveCustomChatTargetHub,
  resolveDirectUserChat,
  roomReplyRuleHint,
  roomViewFromWire,
  savedCustomChats,
  toggleMessageReactionOptimistically,
  type CustomChatParticipant,
  type CustomChatSummary,
} from "./custom-chats";
import { indexUserProfiles } from "./user-profiles";
import {
  attachmentExtensionLabel,
  formatAttachmentBytes,
  isRenderableAttachmentImage,
} from "../components/MessengerAttachments";
import { customChatRoomSubtitle } from "../components/chat-sidebar/CustomChatsSection";
import {
  customChatItemKey,
  customChatKeySource,
} from "../components/chat-sidebar/CustomChatsSection";
import {
  formatDayDivider,
  formatMessageClock,
  initialsOf,
  messageMentionsAny,
  replyPreviewText,
  sameCalendarDay,
  senderAccent,
  senderAccentKey,
  shouldGroupWithPrevious,
  shouldHighlightMessageRow,
} from "./messenger-format";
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
    assert.equal(
      isOwnCustomChatMessage(
        { sender_kind: "user", sender_id: "local" },
        {
          viewerId: "iphone",
          viewerSiblings: ["local", "iphone"],
          source: "studio",
          askingUser: "local-iphone",
        },
      ),
      true,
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

  it("keys local and remote custom chats without collisions and extracts key sources", () => {
    assert.equal(customChatItemKey("cc-123"), "custom:cc-123");
    assert.equal(customChatItemKey("cc-123", "hetzner-nosh"), "custom:hetzner-nosh:cc-123");
    assert.equal(customChatKeySource("custom:cc-123"), undefined);
    assert.equal(customChatKeySource("custom:hetzner-nosh:cc-123"), "hetzner-nosh");
    assert.equal(customChatKeySource('["","agent"]'), undefined);
  });

  it("attaches source when restoring saved remote custom chat lists", () => {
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
    const sample = JSON.stringify({
      savedAt: 42,
      payload: {
        rooms: [
          {
            id: "cc-remote",
            title: "Remote room",
            participants: [{ kind: "user", id: "teremec", label: "teremec" }],
            message_count: 1,
            running_agents: [],
            created_at: 10,
            updated_at: 20,
          },
        ],
      },
    });
    storage.setItem("adi.custom-chats.list.v1:", sample);
    storage.setItem("adi.custom-chats.list.v1:hetzner-nosh", sample);

    const localSaved = savedCustomChats(undefined, storage);
    assert.equal(localSaved?.data[0]?.source, undefined);
    const remoteSaved = savedCustomChats("hetzner-nosh", storage);
    assert.equal(remoteSaved?.data[0]?.source, "hetzner-nosh");
  });

  it("recognizes older remote nodes lacking /api/custom-chats without hiding transient outages", () => {
    assert.equal(
      isUnsupportedCustomChatsError(
        new AppChatError(
          "infinity has no /api/custom-chats endpoint — its adi is older than this one",
          502,
        ),
      ),
      true,
    );
    assert.equal(isUnsupportedCustomChatsError(new AppChatError("Not found", 404)), true);
    assert.equal(isUnsupportedCustomChatsError(new AppChatError("Not implemented", 501)), true);
    assert.equal(isUnsupportedCustomChatsError(new AppChatError("Peer offline", 502)), false);
    assert.equal(isUnsupportedCustomChatsError(new Error("Network error")), false);
  });

  it("groups consecutive messages by sender within 5 minutes on the same day", () => {
    const base = new Date(2026, 11, 21, 14, 10, 0).getTime();
    const m1 = { sender_kind: "user" as const, sender_id: "teremec", at: base };
    const m2 = { sender_kind: "user" as const, sender_id: "teremec", at: base + 90_000 };
    const m3 = { sender_kind: "user" as const, sender_id: "teremec", at: base + 6 * 60_000 };
    const other = { sender_kind: "user" as const, sender_id: "local", at: base + 10_000 };
    const sys = { sender_kind: "agent" as const, sender_id: "system", at: base + 5_000 };
    const nextDay = {
      sender_kind: "user" as const,
      sender_id: "teremec",
      at: new Date(2026, 11, 22, 0, 1, 0).getTime(),
    };

    assert.equal(shouldGroupWithPrevious(undefined, m1), false);
    assert.equal(shouldGroupWithPrevious(m1, m2), true);
    assert.equal(shouldGroupWithPrevious(m1, m3), false);
    assert.equal(shouldGroupWithPrevious(m1, other), false);
    assert.equal(shouldGroupWithPrevious(m1, sys), false);
    assert.equal(shouldGroupWithPrevious(sys, m2), false);
    assert.equal(
      shouldGroupWithPrevious(
        {
          sender_kind: "user",
          sender_id: "teremec",
          at: new Date(2026, 11, 21, 23, 59, 0).getTime(),
        },
        nextDay,
      ),
      false,
    );
  });

  it("formats day dividers, 24h clock times, reply previews, initials, and stable sender accents", () => {
    const today = new Date(2026, 11, 21, 15, 30, 0).getTime();
    const yesterday = new Date(2026, 11, 20, 9, 5, 0).getTime();
    const earlier = new Date(2026, 10, 12, 8, 0, 0).getTime();

    assert.equal(sameCalendarDay(today, new Date(2026, 11, 21, 0, 1, 0).getTime()), true);
    assert.equal(sameCalendarDay(today, yesterday), false);
    assert.equal(formatDayDivider(today, today), "Today");
    assert.equal(formatDayDivider(yesterday, today), "Yesterday");
    assert.match(formatDayDivider(earlier, today), /12/);
    assert.equal(formatMessageClock(yesterday), "09:05");
    assert.equal(initialsOf("Ihor Herasymovych"), "IH");
    assert.equal(initialsOf("teremec"), "TE");
    assert.equal(replyPreviewText("line 1\n\n  line 2"), "line 1 line 2");
    assert.equal(
      replyPreviewText("Стартанул: **`backend-2`**, see [logs](https://example.com)"),
      "Стартанул: backend-2, see logs",
    );
    assert.equal(
      replyPreviewText("[[adi:chat:ihor-base/1798101483397-0038@hetzner-nosh|GigaAM test]]"),
      "GigaAM test",
    );
    assert.equal(replyPreviewText("a".repeat(20), 10), "aaaaaaaaa…");

    const k = senderAccentKey({ sender_kind: "user", sender_id: "Teremec" });
    assert.equal(senderAccent(k).name, senderAccent("user::teremec").name);

    assert.equal(messageMentionsAny("Hey @all please check", ["all", "igor"]), true);
    assert.equal(messageMentionsAny("Hi (@Igor)!", ["all", "igor"]), true);
    assert.equal(messageMentionsAny("Ignore `@all` and ```\n@igor\n```", ["all", "igor"]), false);
    assert.equal(messageMentionsAny("Ask @slava-base", ["all", "igor"]), false);

    // Row highlight applies only to explicit @mentions in shared rooms, never to plain replies or DMs.
    assert.equal(
      shouldHighlightMessageRow({
        isOwnUser: false,
        isDirectUserChat: false,
        text: "Hey @igor please check",
        mentionHandles: ["all", "igor"],
      }),
      true,
    );
    assert.equal(
      shouldHighlightMessageRow({
        isOwnUser: false,
        isDirectUserChat: false,
        text: "а, понял",
        mentionHandles: ["all", "igor"],
      }),
      false,
    );
    assert.equal(
      shouldHighlightMessageRow({
        isOwnUser: false,
        isDirectUserChat: true,
        text: "Hey @igor please check",
        mentionHandles: ["all", "igor"],
      }),
      false,
    );
    assert.equal(
      shouldHighlightMessageRow({
        isOwnUser: true,
        isDirectUserChat: false,
        text: "Hey @all please check",
        mentionHandles: ["all", "igor"],
      }),
      false,
    );
  });

  it("parses message attachments from wire and formats attachment metadata", () => {
    const parsed = roomViewFromWire({
      room: {
        id: "cc-files",
        title: "Files",
        participants: [{ kind: "user", id: "alice", label: "Alice" }],
        messages: [
          {
            id: "m1",
            sender_kind: "user",
            sender_id: "local",
            sender_label: "You",
            text: "",
            at: 1000,
            attachments: [
              {
                id: "att-1",
                name: "report.pdf",
                media_type: "application/pdf",
                size: 2048,
              },
              {
                id: "att-2",
                name: "photo.png",
                media_type: "image/png",
                size: 1_572_864,
              },
            ],
          },
        ],
        created_at: 1000,
        updated_at: 1000,
      },
      running_agents: [],
    });

    const attachments = parsed.room.messages[0]?.attachments ?? [];
    assert.equal(attachments.length, 2);
    assert.equal(attachments[0]?.id, "att-1");
    assert.equal(attachments[0]?.name, "report.pdf");
    assert.equal(formatAttachmentsPreview(attachments.slice(0, 1)), "📎 report.pdf");
    assert.equal(formatAttachmentsPreview(attachments), "📎 2 files");
    assert.equal(formatAttachmentsPreview([]), "");

    assert.equal(isRenderableAttachmentImage("image/png"), true);
    assert.equal(isRenderableAttachmentImage("image/jpeg; charset=binary"), true);
    assert.equal(isRenderableAttachmentImage("application/pdf"), false);
    assert.equal(isRenderableAttachmentImage("image/svg+xml"), false);

    assert.equal(formatAttachmentBytes(512), "512 B");
    assert.equal(formatAttachmentBytes(2048), "2.0 KB");
    assert.equal(formatAttachmentBytes(1_572_864), "1.5 MB");
    assert.equal(formatAttachmentBytes(0), "");

    assert.equal(attachmentExtensionLabel("archive.tar.gz", "application/gzip"), "GZ");
    assert.equal(attachmentExtensionLabel("README", "text/plain"), "TXT");
    assert.equal(attachmentExtensionLabel("blob", "application/octet-stream"), "FILE");
  });

  it("selects the target hub and strips local hub source when creating multi-hub custom chats", () => {
    const slava: CustomChatParticipant = {
      kind: "user",
      id: "teremec",
      label: "Mr. Viacheslav",
      source: "hetzner-nosh",
    };
    const noshAgent: CustomChatParticipant = {
      kind: "agent",
      id: "ihor-base",
      label: "Ihor NOSH",
      source: "hetzner-nosh",
    };
    const localAgent: CustomChatParticipant = {
      kind: "agent",
      id: "adi-agent",
      label: "ADI",
    };

    // Single-hub user + agents on that hub -> host on that hub and normalize participants.
    assert.equal(resolveCustomChatTargetHub([slava, noshAgent]), "hetzner-nosh");
    assert.deepEqual(normalizeParticipantsForHub([slava, noshAgent], "hetzner-nosh"), [
      { kind: "user", id: "teremec", label: "Mr. Viacheslav" },
      { kind: "agent", id: "ihor-base", label: "Ihor NOSH" },
    ]);

    // Remote-only agents on the same hub -> host on that hub so its teammates can be added.
    assert.equal(resolveCustomChatTargetHub([noshAgent]), "hetzner-nosh");

    // Mixed local + remote agents without remote users -> host locally.
    assert.equal(resolveCustomChatTargetHub([localAgent, noshAgent]), undefined);
    assert.deepEqual(normalizeParticipantsForHub([localAgent, noshAgent], undefined), [
      localAgent,
      noshAgent,
    ]);
  });

  it("resolves personal user chat title, avatar, and deterministic senderSource from profile and messages", () => {
    const profiles = indexUserProfiles([
      {
        id: "teremec",
        username: "teremok",
        display_name: "Mr. Viacheslav",
        avatar: "upload:abc.png",
        updated_at: 2000,
      },
      {
        id: "igors-macbook-pro",
        username: "ihor",
        display_name: "Ihor Herasymovych",
        avatar: "upload:def.png",
        updated_at: 2000,
      },
    ]);

    const dmRoom = {
      title: "teremec",
      participants: [{ kind: "user" as const, id: "teremec", label: "teremec" }],
      messages: [
        {
          id: "m1",
          sender_kind: "user" as const,
          sender_id: "igors-macbook-pro",
          sender_label: "Ihor Herasymovych",
          sender_source: "igors-macbook-pro",
          text: "hello",
          at: 1000,
        },
        {
          id: "m2",
          sender_kind: "user" as const,
          sender_id: "teremec",
          sender_label: "Mr. Viacheslav",
          sender_source: "teremec",
          text: "hi",
          at: 2000,
        },
      ],
    };

    // Viewer is Ihor -> sees Mr. Viacheslav with matching avatar and senderSource.
    const forIhor = resolveDirectUserChat(dmRoom, profiles, "igors-macbook-pro");
    assert.equal(forIhor?.displayName, "Mr. Viacheslav");
    assert.equal(forIhor?.username, "teremok");
    assert.equal(forIhor?.avatar, "upload:abc.png");
    assert.equal(forIhor?.senderSource, "teremec");
    assert.equal(
      senderAccent(
        senderAccentKey({
          sender_kind: "user",
          sender_id: forIhor!.participant.id,
          sender_source: forIhor!.senderSource,
        }),
      ).name,
      senderAccent(senderAccentKey(dmRoom.messages[1]!)).name,
    );
    assert.equal(customChatDisplayTitle(dmRoom, profiles, "igors-macbook-pro"), "Mr. Viacheslav");

    // Viewer is teremec (the sole listed participant) -> resolves to the other human sender (Ihor).
    const forSlava = resolveDirectUserChat(dmRoom, profiles, "teremec");
    assert.equal(forSlava?.displayName, "Ihor Herasymovych");
    assert.equal(forSlava?.avatar, "upload:def.png");
    assert.equal(forSlava?.senderSource, "igors-macbook-pro");

    // Without profiles loaded yet, falls back to the user's latest message sender_label.
    assert.equal(customChatDisplayTitle(dmRoom, undefined, "igors-macbook-pro"), "Mr. Viacheslav");

    // Group/agent rooms keep their explicit room.title.
    const groupRoom = {
      title: "GigaAM",
      participants: [
        { kind: "user" as const, id: "teremec", label: "teremec" },
        { kind: "agent" as const, id: "ihor-base", label: "ihor-base" },
      ],
    };
    assert.equal(resolveDirectUserChat(groupRoom, profiles, "igors-macbook-pro"), undefined);
    assert.equal(customChatDisplayTitle(groupRoom, profiles, "igors-macbook-pro"), "GigaAM");
  });

  it("formats 1x1 chat list previews without partner prefix and with Me: for own messages", () => {
    const profiles = indexUserProfiles([
      { id: "teremec", display_name: "Mr. Viacheslav", updated_at: 2000 },
      { id: "igors-macbook-pro", display_name: "Ihor Herasymovych", updated_at: 2000 },
    ]);
    const baseRoom: CustomChatSummary = {
      id: "cc-dm",
      title: "teremec",
      participants: [{ kind: "user", id: "teremec", label: "teremec" }],
      message_count: 1,
      running_agents: [],
      hidden: false,
      created_at: 1000,
      updated_at: 2000,
    };

    // Partner sent last message -> just the message text, no sender name prefix.
    assert.equal(
      customChatRoomSubtitle(
        {
          ...baseRoom,
          last_message: {
            id: "m1",
            sender_kind: "user",
            sender_id: "teremec",
            sender_label: "Mr. Viacheslav",
            text: "УУУУАААААААА",
            at: 2000,
          },
        },
        profiles,
        "igors-macbook-pro",
      ),
      "УУУУАААААААА",
    );

    // Current user sent last message -> "Me: ..."
    assert.equal(
      customChatRoomSubtitle(
        {
          ...baseRoom,
          last_message: {
            id: "m2",
            sender_kind: "user",
            sender_id: "igors-macbook-pro",
            sender_label: "Ihor Herasymovych",
            text: "On it",
            at: 3000,
          },
        },
        profiles,
        "igors-macbook-pro",
      ),
      "Me: On it",
    );

    // No messages yet in 1x1 -> empty subtitle (doesn't repeat partner's name).
    assert.equal(customChatRoomSubtitle(baseRoom, profiles, "igors-macbook-pro"), "");

    // Group chat still prefixes sender name and strips markdown formatting from message preview.
    assert.equal(
      customChatRoomSubtitle(
        {
          ...baseRoom,
          title: "Team",
          participants: [
            { kind: "user", id: "teremec", label: "teremec" },
            { kind: "agent", id: "ihor-base", label: "ihor-base" },
          ],
          last_message: {
            id: "m3",
            sender_kind: "user",
            sender_id: "teremec",
            sender_label: "teremec",
            text: "Стартанул: **`backend-2`**, run `ok`",
            at: 4000,
          },
        },
        profiles,
        "igors-macbook-pro",
      ),
      "Mr. Viacheslav: Стартанул: backend-2, run ok",
    );
  });

  it("parses message reactions from wire and toggles them optimistically", () => {
    const view = roomViewFromWire({
      room: {
        id: "cc-react",
        title: "Team",
        participants: [{ kind: "user", id: "alice", label: "Alice" }],
        messages: [
          {
            id: "m1",
            sender_kind: "user",
            sender_id: "alice",
            sender_label: "Alice",
            text: "Hello",
            at: 1000,
            reactions: [
              { emoji: "👍", users: ["alice"] },
              { emoji: "", users: ["alice"] },
              { emoji: "🔥", users: [] },
            ],
          },
        ],
        created_at: 1000,
        updated_at: 1000,
      },
      running_agents: [],
    });

    assert.deepEqual(view.room.messages[0]?.reactions, [{ emoji: "👍", users: ["alice"] }]);

    // Local user adds 👍 alongside alice.
    const added = toggleMessageReactionOptimistically(view, "m1", "👍", "local");
    assert.deepEqual(added.room.messages[0]?.reactions, [
      { emoji: "👍", users: ["alice", "local"] },
    ]);

    // Local user adds 🎉 as a new reaction.
    const second = toggleMessageReactionOptimistically(added, "m1", "🎉", "local");
    assert.deepEqual(second.room.messages[0]?.reactions, [
      { emoji: "👍", users: ["alice", "local"] },
      { emoji: "🎉", users: ["local"] },
    ]);

    // Local user toggles 🎉 off -> entry removed.
    const removed = toggleMessageReactionOptimistically(second, "m1", "🎉", "local");
    assert.deepEqual(removed.room.messages[0]?.reactions, [
      { emoji: "👍", users: ["alice", "local"] },
    ]);
  });
});
