import assert from "node:assert/strict";
import test from "node:test";

import {
  defaultNotificationSettings,
  isConversationStartedByMe,
  isLaunchedByOtherHuman,
  isRunTrulyFinished,
  isViewingNotificationTarget,
  normalizeNotificationsState,
  parseHumanLauncher,
  sortNotifications,
  type NotificationItem,
} from "./notifications-api";

function makeItem(overrides: Partial<NotificationItem>): NotificationItem {
  return {
    id: "n1",
    category: "started_by_me",
    kind: "finished",
    tier: "outcome",
    title: "coder finished",
    body: "Done",
    href: "/chats/r1",
    created_at: 1_000,
    read: false,
    resolved: true,
    desktop: true,
    sound: true,
    ...overrides,
  };
}

test("normalizes notifications state and attaches remote node query param", () => {
  const state = normalizeNotificationsState(
    {
      items: [
        {
          id: "ask:coder:r1:a1",
          category: "started_by_me",
          kind: "need_answer",
          tier: "blocking",
          title: "coder needs your answer",
          body: "Deploy now?",
          href: "/chats/r1",
          agent: "coder",
          run_id: "r1",
          created_at: 5_000,
          read: false,
          resolved: false,
          desktop: true,
          sound: true,
        },
      ],
      watched_threads: ["coder:r1"],
      server_now: 6_000,
    },
    "studio",
  );

  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].href, "/chats/r1?node=studio");
  assert.equal(state.items[0].source, "studio");
  assert.equal(state.attention_count, 1);
  assert.equal(state.unread_count, 1);
  assert.deepEqual(state.settings, defaultNotificationSettings());
});

test("sorts unread blockers before errors, outcomes, read, and snoozed items", () => {
  const ordered = sortNotifications([
    makeItem({ id: "read-old", read: true, created_at: 9_000 }),
    makeItem({ id: "snoozed", snoozed_until: 99_999, tier: "blocking", created_at: 10_000 }),
    makeItem({ id: "outcome", tier: "outcome", created_at: 8_000 }),
    makeItem({ id: "error", tier: "error", created_at: 7_000 }),
    makeItem({ id: "blocker", tier: "blocking", created_at: 6_000 }),
  ]);

  assert.deepEqual(
    ordered.map((item) => item.id),
    ["blocker", "error", "outcome", "read-old", "snoozed"],
  );
});

test("suppresses alerts only when viewing the exact visible chat or custom room", () => {
  const localRun = { run_id: "r1", source: undefined };
  const remoteRun = { run_id: "r1", source: "studio" };
  const room = { room_id: "ops", source: undefined };

  assert.equal(isViewingNotificationTarget(localRun, "/chats/r1", "", true), true);
  assert.equal(isViewingNotificationTarget(localRun, "/chats/r1", "", false), false);
  assert.equal(isViewingNotificationTarget(localRun, "/chats/r2", "", true), false);
  assert.equal(isViewingNotificationTarget(localRun, "/chats/r1", "?node=studio", true), false);
  assert.equal(isViewingNotificationTarget(remoteRun, "/chats/r1", "?node=studio", true), true);
  assert.equal(isViewingNotificationTarget(room, "/chats/custom/ops", "", true), true);
  assert.equal(isViewingNotificationTarget(room, "/tasks", "", true), false);
});

test("identifies conversations started by the current user including machine tags", () => {
  assert.equal(isConversationStartedByMe({ launchedBy: "human", askingUser: null }), true);
  assert.equal(isConversationStartedByMe({ launchedBy: "human@studio", askingUser: null }), true);
  assert.equal(isConversationStartedByMe({ launchedBy: "human:igor", askingUser: "igor" }), true);
  assert.equal(
    isConversationStartedByMe({ launchedBy: "human:igor@laptop-b", askingUser: "igor" }),
    true,
  );
  assert.equal(
    isConversationStartedByMe({ launchedBy: "human:pat@laptop-b", askingUser: "igor" }),
    false,
  );
  assert.equal(isConversationStartedByMe({ launchedBy: "agent:coder", askingUser: null }), false);
  assert.equal(isConversationStartedByMe({ launchedBy: "automation", askingUser: null }), false);
  assert.equal(isConversationStartedByMe({ launchedBy: "", askingUser: null }), false);

  assert.deepEqual(parseHumanLauncher("human@studio"), {
    isHuman: true,
    user: null,
    machine: "studio",
  });
  assert.deepEqual(parseHumanLauncher("human:igor@laptop-b"), {
    isHuman: true,
    user: "igor",
    machine: "laptop-b",
  });

  // Peers sharing credential username `"adi"` on a remote node are separated by @machine.
  assert.equal(
    isConversationStartedByMe(
      { source: "hetzner-nosh", launchedBy: "human:adi@igors-macbook-pro", askingUser: "adi" },
      "igors-macbook-pro",
    ),
    true,
  );
  assert.equal(
    isConversationStartedByMe(
      { source: "hetzner-nosh", launchedBy: "human:adi@teremec", askingUser: "adi" },
      "igors-macbook-pro",
    ),
    false,
  );
  assert.equal(
    isConversationStartedByMe(
      { source: "hetzner-nosh", launchedBy: "human:adi", askingUser: "adi" },
      "igors-macbook-pro",
    ),
    true,
  );

  // `isLaunchedByOtherHuman` flags another peer's launches while preserving own & automated runs.
  assert.equal(
    isLaunchedByOtherHuman(
      { source: "hetzner-nosh", launchedBy: "human:adi@teremec", askingUser: "adi" },
      "igors-macbook-pro",
    ),
    true,
  );
  assert.equal(
    isLaunchedByOtherHuman(
      { source: "hetzner-nosh", launchedBy: "human:adi@igors-macbook-pro", askingUser: "adi" },
      "igors-macbook-pro",
    ),
    false,
  );
  assert.equal(
    isLaunchedByOtherHuman(
      { source: "hetzner-nosh", launchedBy: "human:adi", askingUser: "adi" },
      "igors-macbook-pro",
    ),
    false,
  );
  assert.equal(
    isLaunchedByOtherHuman({ source: undefined, launchedBy: "automation", askingUser: null }),
    false,
  );
  assert.equal(
    isLaunchedByOtherHuman({
      source: undefined,
      launchedBy: "human:slava@teremec",
      askingUser: null,
    }),
    true,
  );

  // Confirmed siblings count as me and are not flagged as other humans.
  assert.equal(
    isConversationStartedByMe(
      { source: undefined, launchedBy: "human:local-iphone@node-2", askingUser: null },
      "local",
      ["local", "node-2"],
    ),
    true,
  );
  assert.equal(
    isLaunchedByOtherHuman(
      { source: undefined, launchedBy: "human:local-iphone@node-2", askingUser: null },
      "local",
      ["local", "node-2"],
    ),
    false,
  );
  assert.equal(
    isConversationStartedByMe(
      {
        source: "igors-macbook-pro",
        launchedBy: "human@igors-macbook-pro",
        askingUser: "local-iphone",
      },
      "node-2",
      ["local", "node-2"],
    ),
    true,
  );
  assert.equal(
    isLaunchedByOtherHuman(
      {
        source: "igors-macbook-pro",
        launchedBy: "human@igors-macbook-pro",
        askingUser: "local-iphone",
      },
      "node-2",
      ["local", "node-2"],
    ),
    false,
  );
});

test("treats a run as finished only when no awaits, queue, questions, or waiting state remain", () => {
  assert.equal(isRunTrulyFinished({ running: false, state: "finished" }), true);
  assert.equal(isRunTrulyFinished({ running: false }), true);
  assert.equal(isRunTrulyFinished({ running: true, state: "running" }), false);
  assert.equal(isRunTrulyFinished({ running: false, awaiting: true }), false);
  assert.equal(isRunTrulyFinished({ running: false, hasQueued: true }), false);
  assert.equal(isRunTrulyFinished({ running: false, pendingQuestion: true }), false);
  assert.equal(isRunTrulyFinished({ running: false, state: "waiting" }), false);
});
