/// <reference types="node" />
import { test } from "node:test";
import assert from "node:assert/strict";

import type { Agent, Conversation } from "./app-chat";
import { customChatsPollMs } from "./app-chat-queries";
import {
  activeThreadConversations,
  conversationAge,
  conversationSections,
  matchesConversationFilter,
  mergeThreadPages,
  nextOlderThreadsCursor,
  orderUnifiedSidebarItems,
  paginationTokens,
  pinnedChatItemKey,
  pinnedConversations,
  reorderAgentKeys,
  sourceHasMoreOlderThreads,
  type SidebarSourceState,
} from "./app-chat-sidebar";

test("conversation age uses milliseconds and handles missing, future, and older activity", () => {
  const now = Date.UTC(2026, 10, 5);
  for (const value of [0, -1, NaN, Infinity]) assert.equal(conversationAge(value, now), null);
  for (const [elapsed, expected] of [
    [-60, "Just now"],
    [0, "Just now"],
    [59, "Just now"],
    [60, "1m ago"],
    [3599, "59m ago"],
    [3600, "1h ago"],
    [86400, "1d ago"],
    [604800, "1w ago"],
    [2592000, "1mo ago"],
    [31536000, "1y ago"],
  ] as const)
    assert.equal(conversationAge(now - elapsed * 1000, now), expected);
});

function conversation(runId: string, values: Partial<Conversation> = {}): Conversation {
  return {
    agent: "designer",
    runId,
    title: runId,
    message: "",
    lastActivity: 0,
    running: false,
    answerable: true,
    interactive: false,
    ...values,
  };
}
function state(
  source: string | undefined,
  conversations: Conversation[],
  values: Partial<SidebarSourceState> = {},
): SidebarSourceState {
  return {
    source,
    conversations,
    total: conversations.length,
    isLoading: false,
    error: null,
    ...values,
  };
}

test("started-by-me compares the launcher with that source's asking identity, including unnamed local people", () => {
  const unnamed = conversation("local", { launchedBy: "human", askingUser: null });
  const mine = conversation("mine", {
    source: "studio",
    launchedBy: "human:igor",
    askingUser: "igor",
  });
  const teammate = conversation("theirs", {
    source: "studio",
    launchedBy: "human:maria",
    askingUser: "igor",
  });
  const unknown = conversation("unknown");
  const machine = conversation("agent", { launchedBy: "agent:planner" });
  assert.equal(matchesConversationFilter(unnamed, "me", null), true);
  assert.equal(matchesConversationFilter({ ...unnamed, launchedBy: "human:" }, "me", null), true);
  assert.equal(matchesConversationFilter(mine, "me", null), true);
  assert.equal(matchesConversationFilter(teammate, "me", null), false);
  assert.equal(matchesConversationFilter(teammate, "mine", null), true);
  assert.equal(matchesConversationFilter(unknown, "mine", null), false);
  assert.equal(matchesConversationFilter(machine, "mine", null), false);
  assert.equal(matchesConversationFilter({ ...unnamed, askingUser: "igor" }, "me", null), false);
});

test("agent stars determine Only starred; pending questions do not bypass filters, only the active source does", () => {
  const starredChat = conversation("chat", { starred: true });
  assert.equal(matchesConversationFilter(starredChat, "starred", null), false);
  assert.equal(
    matchesConversationFilter({ ...starredChat, agentStarred: true }, "starred", null),
    true,
  );
  const automationPending = conversation("question", {
    pendingQuestion: true,
    launchedBy: "automation",
  });
  const subagentPending = conversation("subagent-question", {
    pendingQuestion: true,
    launchedBy: "agent:adi-agent",
    agentStarred: false,
  });
  const myPending = conversation("my-question", {
    pendingQuestion: true,
    launchedBy: "human",
    agentStarred: true,
  });
  for (const filter of ["starred", "mine", "me"] as const) {
    assert.equal(matchesConversationFilter(automationPending, filter, null), false);
    assert.equal(matchesConversationFilter(subagentPending, filter, null), false);
    assert.equal(matchesConversationFilter(myPending, filter, null), true);
    assert.equal(matchesConversationFilter(starredChat, filter, starredChat), true);
    assert.equal(
      matchesConversationFilter({ ...starredChat, source: "studio" }, filter, starredChat),
      false,
    );
  }
});

function agent(name: string, values: Partial<Agent> = {}): Agent {
  return {
    name,
    running: false,
    runnable: true,
    ...values,
  };
}

test("agent groups separate same-named agents across machines and include idle launchable agents", () => {
  const localAgent = agent("support", { displayName: "Customer Support Agent", starred: true });
  const remoteAgent = agent("support", { source: "studio", displayName: "Studio Support" });
  const idleAgent = agent("devops", { displayName: "DevOps & SRE Agent" });
  const readOnlyAgent = agent("observer", { caps: { answerable: false } });
  const localChat = conversation("c1", {
    agent: "support",
    agentDisplayName: "Customer Support Agent",
    lastActivity: 200,
  });
  const remoteChat = conversation("c2", {
    agent: "support",
    source: "studio",
    agentDisplayName: "Studio Support",
    lastActivity: 100,
  });
  const sections = conversationSections(
    [localChat, remoteChat],
    [state(undefined, [localChat]), state("studio", [remoteChat])],
    "agent",
    "",
    { agents: [localAgent, remoteAgent, idleAgent, readOnlyAgent] },
  );
  assert.deepEqual(
    sections.map((section) => [section.label, section.agent?.source, section.conversations.length]),
    [
      ["Customer Support Agent", undefined, 1],
      ["Studio Support", "studio", 1],
      ["DevOps & SRE Agent", undefined, 0],
      ["observer", undefined, 0],
    ],
  );
  assert.equal(new Set(sections.map((section) => section.key)).size, 4);
  assert.equal(sections[0].agent?.status, "active");
  assert.equal(sections[0].agent?.statusLabel, "Idle");
  assert.equal(sections[0].agent?.launchable, true);
  assert.equal(sections[2].agent?.status, "active");
  assert.equal(sections[2].agent?.statusLabel, "Idle");
  assert.equal(sections[3].agent?.status, "read-only");
  assert.equal(sections[3].agent?.launchable, false);
});

test("agent groups prioritize needs-answer, running, awaiting, recent chats, then starred idle agents", () => {
  const agents = [
    agent("idle-z", { displayName: "Zeta" }),
    agent("idle-starred", { displayName: "Starred Idle", starred: true }),
    agent("recent", { displayName: "Recent" }),
    agent("awaiting", { displayName: "Awaiting" }),
    agent("running", { displayName: "Running", running: true }),
    agent("question", { displayName: "Question" }),
  ];
  const rows = [
    conversation("r1", { agent: "recent", lastActivity: 500 }),
    conversation("r2", { agent: "awaiting", awaiting: true, lastActivity: 200 }),
    conversation("r3", { agent: "question", pendingQuestion: true, lastActivity: 100 }),
  ];
  const sections = conversationSections(rows, [state(undefined, rows)], "agent", "", { agents });
  assert.deepEqual(
    sections.map((section) => [
      section.agent?.name,
      section.agent?.status,
      section.agent?.attentionCount,
      section.agent?.activeCount,
    ]),
    [
      ["question", "needs-answer", 1, 0],
      ["running", "running", 0, 0],
      ["awaiting", "awaiting", 0, 1],
      ["recent", "active", 0, 0],
      ["idle-starred", "active", 0, 0],
      ["idle-z", "active", 0, 0],
    ],
  );
});

test("agent groups respect starred filter and search across both agent names and chat titles", () => {
  const agents = [
    agent("support", { displayName: "Customer Support Agent", starred: true }),
    agent("devops", { displayName: "DevOps & SRE Agent", starred: false }),
  ];
  const chat = conversation("refund", {
    agent: "support",
    title: "Refund request - David L.",
    lastActivity: 100,
  });
  const starredOnly = conversationSections([chat], [state(undefined, [chat])], "agent", "", {
    agents,
    filter: "starred",
  });
  assert.deepEqual(
    starredOnly.map((section) => section.agent?.name),
    ["support"],
  );

  // Searching under `filter: "starred"` still discovers matching unstarred agents.
  const searchUnderStarred = conversationSections(
    [chat],
    [state(undefined, [chat])],
    "agent",
    "devops",
    { agents, filter: "starred" },
  );
  assert.deepEqual(
    searchUnderStarred.map((section) => section.agent?.name),
    ["devops"],
  );

  // Explicitly included folder agents survive `filter: "starred"` even with an empty search.
  const folderIncluded = conversationSections([chat], [state(undefined, [chat])], "agent", "", {
    agents,
    filter: "starred",
    includeAgentKeys: new Set([JSON.stringify(["", "devops"])]),
  });
  assert.deepEqual(
    folderIncluded.map((section) => section.agent?.name),
    ["support", "devops"],
  );

  const byAgentName = conversationSections([chat], [state(undefined, [chat])], "agent", "devops", {
    agents,
  });
  assert.deepEqual(
    byAgentName.map((section) => section.agent?.name),
    ["devops"],
  );

  const byChatTitle = conversationSections([chat], [state(undefined, [chat])], "agent", "refund", {
    agents,
  });
  assert.deepEqual(
    byChatTitle.map((section) => [section.agent?.name, section.conversations.length]),
    [["support", 1]],
  );

  assert.deepEqual(
    conversationSections([chat], [state(undefined, [chat])], "agent", "no-match", { agents }),
    [],
  );
});

test("agent groups carry native server per-agent pagination totals without leaking across agents", () => {
  const agents = [agent("busy"), agent("quiet")];
  const busyChat = conversation("b1", { agent: "busy", lastActivity: 200 });
  const quietChat = conversation("q1", { agent: "quiet", lastActivity: 100 });
  const source = state(undefined, [busyChat, quietChat], {
    total: 12,
    loaded: 2,
    groups: [
      { agent: "busy", label: "busy", conversations: [busyChat], total: 10, loaded: 1 },
      { agent: "quiet", label: "quiet", conversations: [quietChat], total: 2, loaded: 1 },
    ],
  });
  const sections = conversationSections([busyChat, quietChat], [source], "agent", "", { agents });
  assert.deepEqual(
    sections.map((section) => [section.agent?.name, section.pages]),
    [
      ["busy", [{ source: undefined, agent: "busy", total: 10, loaded: 1 }]],
      ["quiet", [{ source: undefined, agent: "quiet", total: 2, loaded: 1 }]],
    ],
  );
});

test("agent groups respect persisted drag-and-drop order while keeping unordered agents after", () => {
  const keys = ["a", "b", "c"];
  assert.deepEqual(reorderAgentKeys(keys, "c", "a", "before"), ["c", "a", "b"]);
  assert.deepEqual(reorderAgentKeys(keys, "a", "b", "after"), ["b", "a", "c"]);
  assert.deepEqual(reorderAgentKeys(keys, "b", "b", "before"), ["a", "b", "c"]);

  const agents = [agent("alpha"), agent("beta"), agent("gamma")];
  const order = [JSON.stringify(["", "gamma"]), JSON.stringify(["", "alpha"])];
  const sections = conversationSections([], [state(undefined, [])], "agent", "", {
    agents,
    agentOrder: order,
  });
  assert.deepEqual(
    sections.map((section) => section.agent?.name),
    ["gamma", "alpha", "beta"],
  );
});

test("activeThreadConversations returns unstarred running, waiting, and recently finished (<=12h) chats ordered by urgency and search", () => {
  const now = Date.UTC(2026, 11, 13, 6, 45, 0);
  const rows = [
    conversation("old-finished", { lastActivity: now - 13 * 60 * 60_000 }),
    conversation("old-starred", {
      starred: true,
      lastActivity: now - 48 * 60 * 60_000,
      agent: "support",
    }),
    conversation("running-starred", {
      starred: true,
      running: true,
      lastActivity: now - 2 * 60_000,
      agent: "support",
    }),
    conversation("recent-finished", { lastActivity: now - 6 * 60 * 60_000, agent: "support" }),
    conversation("awaiting", { awaiting: true, lastActivity: now - 40 * 60_000, agent: "ops" }),
    conversation("running-old", { running: true, lastActivity: now - 50 * 60_000, agent: "ops" }),
    conversation("running-new", {
      running: true,
      lastActivity: now - 5 * 60_000,
      agent: "support",
    }),
    conversation("question", {
      pendingQuestion: true,
      lastActivity: now - 60 * 60_000,
      agent: "support",
    }),
  ];

  assert.deepEqual(
    activeThreadConversations(rows, "", now).map((item) => item.runId),
    ["question", "running-new", "running-old", "awaiting", "recent-finished"],
  );
  assert.deepEqual(
    activeThreadConversations(rows, "support", now).map((item) => item.runId),
    ["question", "running-new", "recent-finished"],
  );
});

test("activeThreadConversations backfills minCount inactive unstarred threads below live active threads", () => {
  const now = Date.UTC(2026, 11, 13, 6, 45, 0);
  const rows = [
    conversation("running-1", {
      running: true,
      lastActivity: now - 5 * 60_000,
      agent: "slava-base",
    }),
    conversation("starred-old", {
      starred: true,
      lastActivity: now - 20 * 60 * 60_000,
      agent: "slava-base",
    }),
    conversation("old-newest", { lastActivity: now - 24 * 60 * 60_000, agent: "slava-base" }),
    conversation("old-middle", { lastActivity: now - 48 * 60 * 60_000, agent: "slava-base" }),
    conversation("old-oldest", { lastActivity: now - 72 * 60 * 60_000, agent: "slava-base" }),
  ];

  // With minCount: 2, keeps the active running thread at the top + 2 most recent older inactive
  // threads (skipping starred), so active threads never eat into the minCount budget.
  assert.deepEqual(
    activeThreadConversations(rows, "", now, { minCount: 2 }).map((item) => item.runId),
    ["running-1", "old-newest", "old-middle"],
  );
  // Higher minCount returns all remaining older threads in descending recency order.
  assert.deepEqual(
    activeThreadConversations(rows, "", now, { minCount: 15 }).map((item) => item.runId),
    ["running-1", "old-newest", "old-middle", "old-oldest"],
  );
});

test("pinnedConversations deduplicates starred chats across active threads and index rows, respecting search and urgency", () => {
  const now = Date.UTC(2026, 11, 13, 6, 45, 0);
  const activeThreads = [
    conversation("old-starred", {
      starred: true,
      lastActivity: now - 48 * 60 * 60_000,
      agent: "support",
    }),
    conversation("unstarred-now", {
      starred: false,
      running: true,
      lastActivity: now - 60_000,
      agent: "ops",
    }),
    conversation("running-starred", {
      starred: true,
      running: true,
      lastActivity: now - 120_000,
      agent: "ops",
    }),
  ];
  const indexRows = [
    // Stale copy of an unstarred chat should not resurrect it when activeThreads has starred: false.
    conversation("unstarred-now", {
      starred: true,
      lastActivity: now - 60_000,
      agent: "ops",
    }),
    // Freshly starred old chat not yet returned by activeThreads appears immediately.
    conversation("newly-starred", {
      starred: true,
      lastActivity: now - 5 * 60_000,
      agent: "support",
    }),
    conversation("regular", { starred: false, lastActivity: now - 30_000, agent: "support" }),
  ];

  assert.deepEqual(
    pinnedConversations(activeThreads, indexRows, "").map((item) => item.runId),
    ["running-starred", "newly-starred", "old-starred"],
  );
  assert.deepEqual(
    pinnedConversations(activeThreads, indexRows, "support").map((item) => item.runId),
    ["newly-starred", "old-starred"],
  );
});

test("orderUnifiedSidebarItems interleaves pinned chats, custom chats, and agents in persisted order", () => {
  const agentA = JSON.stringify(["", "alpha"]);
  const agentB = JSON.stringify(["", "beta"]);
  const room1 = "custom:r1";
  const pinned1 = pinnedChatItemKey({ agent: "alpha", runId: "run-1" });
  const pinnedNew = pinnedChatItemKey({ agent: "beta", runId: "run-2" });

  const items = [
    { kind: "room" as const, key: room1, updatedAt: 10 },
    { kind: "pinned" as const, key: pinned1 },
    { kind: "pinned" as const, key: pinnedNew },
    { kind: "section" as const, key: agentA },
    { kind: "section" as const, key: agentB },
  ];

  const persistedOrder = [agentA, pinned1, room1, agentB];
  // Unordered pinnedNew surfaces at the top until dragged; persisted items follow their saved order.
  assert.deepEqual(
    orderUnifiedSidebarItems(items, persistedOrder, "agent").map((item) => item.key),
    [pinnedNew, agentA, pinned1, room1, agentB],
  );
});

test("only a machine that has custom chats is asked for them every 5 s", () => {
  assert.equal(customChatsPollMs([{ id: "cc-1" }]), 5_000);
  assert.equal(customChatsPollMs([]), 30_000);
  // A machine that has not answered yet, or is down.
  assert.equal(customChatsPollMs(undefined), 30_000);
});

test("paginationTokens produces compact page lists with ellipses for long histories", () => {
  assert.deepEqual(paginationTokens(1, 0), []);
  assert.deepEqual(paginationTokens(1, 1), [1]);
  assert.deepEqual(paginationTokens(3, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(paginationTokens(1, 10), [1, 2, 3, 4, "ellipsis-right", 10]);
  assert.deepEqual(paginationTokens(3, 10), [1, 2, 3, 4, "ellipsis-right", 10]);
  assert.deepEqual(paginationTokens(5, 10), [1, "ellipsis-left", 4, 5, 6, "ellipsis-right", 10]);
  assert.deepEqual(paginationTokens(8, 10), [1, "ellipsis-left", 7, 8, 9, 10]);
  assert.deepEqual(paginationTokens(10, 10), [1, "ellipsis-left", 7, 8, 9, 10]);
});

test("nextOlderThreadsCursor, mergeThreadPages, and sourceHasMoreOlderThreads support keyset delta paging", () => {
  const now = Date.UTC(2026, 10, 5, 12, 0, 0);
  const head = [
    // Hot running chat that is very old must NOT pull the cursor backward.
    conversation("old-running", { running: true, lastActivity: now - 5 * 86_400_000 }),
    // Starred chat must NOT affect cursor or unstarred count.
    conversation("old-starred", { starred: true, lastActivity: now - 4 * 86_400_000 }),
    conversation("r-3", { lastActivity: now - 10_000 }),
    conversation("r-2b", { lastActivity: now - 20_000 }),
    conversation("r-2a", { lastActivity: now - 20_000 }),
  ];

  // Cursor from Page 0 picks the minimum (lastActivity, runId) among inactive unstarred rows.
  assert.deepEqual(nextOlderThreadsCursor(head, [], now), {
    beforeLastActivity: now - 20_000,
    beforeId: "r-2a",
  });

  // Once older delta pages exist, cursor advances from the oldest appended delta row.
  const older = [
    conversation("r-1", { lastActivity: now - 50_000 }),
    conversation("r-0", { lastActivity: now - 90_000 }),
  ];
  assert.deepEqual(nextOlderThreadsCursor(head, older, now), {
    beforeLastActivity: now - 90_000,
    beforeId: "r-0",
  });

  // When Page 0 contains only hot/starred rows, cursor starts at now + 60s with no beforeId.
  assert.deepEqual(nextOlderThreadsCursor(head.slice(0, 2), [], now), {
    beforeLastActivity: now + 60_000,
  });

  // mergeThreadPages keeps live head copy when a previously-older thread wakes up into head.
  const wokenHead = [conversation("r-1", { running: true, lastActivity: now }), ...head];
  const merged = mergeThreadPages(wokenHead, older);
  assert.equal(merged.filter((c) => c.runId === "r-1").length, 1);
  assert.equal(merged[0]?.running, true);
  assert.equal(merged[merged.length - 1]?.runId, "r-0");

  // sourceHasMoreOlderThreads respects exhausted flag and minCount threshold over inactive
  // unstarred rows (excluding starred and live active threads).
  assert.equal(sourceHasMoreOlderThreads(head, false, 3), true); // 3 inactive unstarred in head
  assert.equal(sourceHasMoreOlderThreads(head, false, 4), false);
  assert.equal(sourceHasMoreOlderThreads(head, true, 3), false);
  assert.equal(sourceHasMoreOlderThreads(undefined, false, 3), false);
});

test("remote shared agents exclude other peers' runs from starred/me filters and running status", () => {
  const slavaRun = conversation("slava-run", {
    source: "hetzner-nosh",
    agent: "slava-base",
    agentStarred: true,
    running: true,
    launchedBy: "human:adi@teremec",
    askingUser: "adi",
  });
  const ihorRun = conversation("ihor-run", {
    source: "hetzner-nosh",
    agent: "ihor-base",
    agentStarred: true,
    running: true,
    launchedBy: "human:adi@igors-macbook-pro",
    askingUser: "adi",
  });
  const legacyRun = conversation("legacy-run", {
    source: "hetzner-nosh",
    agent: "ihor-base",
    agentStarred: true,
    launchedBy: "human:adi",
    askingUser: "adi",
  });

  assert.equal(matchesConversationFilter(slavaRun, "starred", null, "igors-macbook-pro"), false);
  assert.equal(matchesConversationFilter(slavaRun, "me", null, "igors-macbook-pro"), false);
  assert.equal(
    matchesConversationFilter(
      { ...slavaRun, pendingQuestion: true },
      "starred",
      null,
      "igors-macbook-pro",
    ),
    false,
  );
  assert.equal(matchesConversationFilter(slavaRun, "mine", null, "igors-macbook-pro"), true);
  assert.equal(matchesConversationFilter(slavaRun, "starred", slavaRun, "igors-macbook-pro"), true);
  assert.equal(matchesConversationFilter(ihorRun, "starred", null, "igors-macbook-pro"), true);
  assert.equal(matchesConversationFilter(ihorRun, "me", null, "igors-macbook-pro"), true);
  assert.equal(matchesConversationFilter(legacyRun, "me", null, "igors-macbook-pro"), true);

  // Remote history-backed agent whose `record.running` is true only because another peer is running
  // shows as Idle once its runs have been loaded and filtered out for the current viewer.
  const slavaAgent = agent("slava-base", {
    source: "hetzner-nosh",
    displayName: "Slava NOSH",
    starred: true,
    running: true,
    caps: { history: true, answerable: true },
  });
  const sections = conversationSections(
    [],
    [
      state("hetzner-nosh", [], {
        loaded: 2,
        groups: [
          { agent: "slava-base", label: "slava-base", conversations: [], total: 2, loaded: 2 },
        ],
      }),
    ],
    "agent",
    "",
    { agents: [slavaAgent], filter: "starred" },
  );
  assert.equal(sections.length, 1);
  assert.equal(sections[0].agent?.status, "active");
  assert.equal(sections[0].agent?.statusLabel, "Idle");
  assert.equal(sections[0].agent?.activeCount, 0);
});
