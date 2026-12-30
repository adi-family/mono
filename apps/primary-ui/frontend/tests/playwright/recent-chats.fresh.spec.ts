import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, test } from "./fixtures";
import { assertNoLayoutOverflow } from "./ux-audit";

interface SeedSession {
  agent: string;
  id: string;
  title: string;
  lastActivity: number;
  startedAt?: number;
  hidden?: boolean;
  starred?: boolean;
  launchedBy?: string;
}

interface SeedAwait {
  id: string;
  agent: string;
  conv: string;
  note?: string;
}

interface SeedQuestion {
  id: string;
  agent: string;
  conv: string;
  askedAt: number;
  note?: string;
}

async function seedStore(
  storeDir: string,
  {
    sessions,
    awaits = [],
    questions = [],
  }: {
    sessions: SeedSession[];
    awaits?: SeedAwait[];
    questions?: SeedQuestion[];
  },
): Promise<void> {
  const dbPath = join(storeDir, "sessions", "sessions.db");
  const db = new DatabaseSync(dbPath);
  try {
    const insertSession = db.prepare(
      `INSERT INTO sessions
        (agent, id, backend, cwd, message, started_at, last_activity, hidden, starred, launched_by, title)
       VALUES (?, ?, 'harness:claude-sdk', '', ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertQuestion = db.prepare(
      `INSERT INTO questions (agent, session, id, asked_at, deadline, json, answer)
       VALUES (?, ?, ?, ?, NULL, ?, NULL)`,
    );
    for (const s of sessions) {
      const startedAt = s.startedAt ?? s.lastActivity - 10_000;
      insertSession.run(
        s.agent,
        s.id,
        s.title,
        startedAt,
        s.lastActivity,
        s.hidden ? 1 : 0,
        s.starred ? 1 : 0,
        s.launchedBy ?? "human",
        s.title,
      );
    }
    for (const q of questions) {
      const payload = JSON.stringify({
        id: q.id,
        agent: q.agent,
        conv: q.conv,
        asked_at: q.askedAt,
        note: q.note ?? "Need confirmation",
        questions: [
          {
            header: "Confirm",
            question: "Proceed with deployment?",
            options: [{ label: "Yes", description: "Continue" }],
            multi_select: false,
          },
        ],
        deadline: null,
        defaults: [],
        answer: null,
      });
      insertQuestion.run(q.agent, q.conv, q.id, q.askedAt, payload);
    }
  } finally {
    db.close();
  }

  if (awaits.length > 0) {
    const awaitsDir = join(storeDir, "awaits");
    await mkdir(awaitsDir, { recursive: true });
    for (const aw of awaits) {
      const record = {
        id: aw.id,
        agent: aw.agent,
        conv: aw.conv,
        note: aw.note ?? "Waiting on check",
        events: [],
        when: {},
        at: 4_102_444_800,
        every: null,
        check: null,
        cwd: "",
        expires_at: null,
        expiry_wakes: false,
        created_at: Math.floor(Date.now() / 1000),
        baseline_seq: 0,
      };
      await writeFile(join(awaitsDir, `${aw.id}.json`), JSON.stringify(record), "utf8");
    }
  }
}

async function readRecentThreadRows(page: import("@playwright/test").Page) {
  const links = page.locator(
    '[data-slot="app-chat-sidebar"] [data-slot="app-active-threads"] [data-slot="app-active-thread-link"]',
  );
  return links.evaluateAll((nodes) =>
    nodes.map((node) => ({
      agent: node.getAttribute("data-agent") ?? "",
      runId: node.getAttribute("data-run") ?? "",
      title: node.getAttribute("title") ?? "",
      text: node.textContent ?? "",
    })),
  );
}

test.describe("Recent chats list — isolated adi-app instance", () => {
  test("hides hidden chats, filters by folder (dir), shows only chats started by me, and loads at least 15 chats plus active chats at the top", async ({
    page,
    startAdi,
  }) => {
    const adi = await startAdi({ installedClis: ["claude"] });
    await adi.seedClaudeLogin({ email: "recent@example.com", organizationType: "claude_max" });

    // Create two projects so we can verify project-based folders alongside manual and source folders.
    for (const id of ["infra", "design"]) {
      const projRes = await adi.api("/api/projects/create", { id, name: id });
      expect(projRes.status).toBe(200);
    }

    // Create agents:
    // - ops-bot (starred, project: infra)
    // - design-bot (starred, project: design)
    // - unstarred-helper (NOT starred — chats started by me here must still show on All/Local)
    // - subagent-worker (NOT starred — floods recent 12h window with subagent/automation runs)
    const agents: Array<{ name: string; project?: string }> = [
      { name: "ops-bot", project: "infra" },
      { name: "design-bot", project: "design" },
      { name: "unstarred-helper" },
      { name: "subagent-worker" },
    ];
    for (const agent of agents) {
      const res = await adi.api("/api/agents/save", {
        name: agent.name,
        backend: "harness:claude-sdk",
        ...(agent.project ? { project: agent.project } : {}),
      });
      expect(res.status).toBe(200);
    }

    // Trigger SessionStore initialization in adi-app so sessions.db exists with the real schema,
    // and read this isolated instance's local machine nickname for `human@<machine>` launches.
    const initRes = await adi.api("/api/graphql", {
      query: "{ activeThreads(hidden: false) { id } }",
    });
    expect(initRes.status).toBe(200);
    const meshRes = await adi.api<{ nickname?: string }>("/api/mesh/status");
    const localMachine = meshRes.data?.nickname?.trim();
    const myTaggedLauncher = localMachine ? `human@${localMachine}` : "human";

    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const min = 60 * 1000;

    const sessions: SeedSession[] = [];
    const awaits: SeedAwait[] = [];
    const questions: SeedQuestion[] = [];

    // --- 1) ops-bot: 3 active chats started by me + 18 inactive chats started by me ---
    // Active #1: pending question (even older than 12h — must still sit at the very top!)
    sessions.push({
      agent: "ops-bot",
      id: "ops-active-question",
      title: "Ops active pending question",
      lastActivity: now - 30 * hour,
      launchedBy: "human",
    });
    questions.push({
      id: "ask-ops-1",
      agent: "ops-bot",
      conv: "ops-active-question",
      askedAt: now - 30 * hour,
    });

    // Active #2 & #3: awaiting chats (newest awaiting first, both above all inactive chats)
    sessions.push({
      agent: "ops-bot",
      id: "ops-active-await-new",
      title: "Ops active awaiting newest",
      lastActivity: now - 5 * min,
      launchedBy: myTaggedLauncher,
    });
    awaits.push({
      id: "aw-ops-new",
      agent: "ops-bot",
      conv: "ops-active-await-new",
    });

    sessions.push({
      agent: "ops-bot",
      id: "ops-active-await-old",
      title: "Ops active awaiting older",
      lastActivity: now - 25 * hour,
      launchedBy: "human",
    });
    awaits.push({
      id: "aw-ops-old",
      agent: "ops-bot",
      conv: "ops-active-await-old",
    });

    // 18 inactive ops-bot chats started by me: 2 within 12h, 16 older than 12h.
    for (let i = 1; i <= 18; i += 1) {
      const ageMs = i <= 2 ? i * 2 * hour : (14 + i) * hour;
      sessions.push({
        agent: "ops-bot",
        id: `ops-me-${String(i).padStart(2, "0")}`,
        title: `Ops my chat ${String(i).padStart(2, "0")}`,
        lastActivity: now - ageMs,
        launchedBy: i % 2 === 0 ? myTaggedLauncher : "human",
      });
    }

    // --- 2) Hidden chats (must NEVER appear anywhere in Recent list) ---
    sessions.push({
      agent: "ops-bot",
      id: "ops-hidden-recent",
      title: "Ops hidden recent chat",
      lastActivity: now - 1 * min,
      hidden: true,
      launchedBy: "human",
    });
    sessions.push({
      agent: "ops-bot",
      id: "ops-hidden-awaiting",
      title: "Ops hidden awaiting chat",
      lastActivity: now - 2 * min,
      hidden: true,
      launchedBy: "human",
    });
    awaits.push({
      id: "aw-ops-hidden",
      agent: "ops-bot",
      conv: "ops-hidden-awaiting",
    });
    sessions.push({
      agent: "ops-bot",
      id: "ops-hidden-older",
      title: "Ops hidden older chat",
      lastActivity: now - 15 * hour,
      hidden: true,
      launchedBy: "human",
    });

    // --- 3) Non-"started by me" chats (automation, subagent, other human, unattributed) ---
    sessions.push({
      agent: "ops-bot",
      id: "ops-automation-recent",
      title: "Ops automation cron chat",
      lastActivity: now - 3 * min,
      launchedBy: "automation",
    });
    sessions.push({
      agent: "ops-bot",
      id: "ops-subagent-awaiting",
      title: "Ops subagent awaiting chat",
      lastActivity: now - 4 * min,
      launchedBy: "agent:design-bot",
    });
    awaits.push({
      id: "aw-ops-subagent",
      agent: "ops-bot",
      conv: "ops-subagent-awaiting",
    });
    sessions.push({
      agent: "ops-bot",
      id: "ops-other-human",
      title: "Ops teammate remote chat",
      lastActivity: now - 6 * min,
      launchedBy: "human:teammate@peer-box",
    });
    sessions.push({
      agent: "ops-bot",
      id: "ops-other-machine",
      title: "Ops other machine chat",
      lastActivity: now - 6.5 * min,
      launchedBy: "human@other-machine-xyz",
    });
    sessions.push({
      agent: "ops-bot",
      id: "ops-unattributed",
      title: "Ops legacy unattributed chat",
      lastActivity: now - 7 * min,
      launchedBy: "",
    });

    // Flood 20 very recent subagent/automation runs on unstarred subagent-worker (mirrors the
    // real-world bug where unstarred subagent bursts starved the 12h recent list in Local folder).
    for (let i = 1; i <= 20; i += 1) {
      sessions.push({
        agent: "subagent-worker",
        id: `subagent-burst-${String(i).padStart(2, "0")}`,
        title: `Subagent burst ${i}`,
        lastActivity: now - i * 30_000,
        launchedBy: i % 2 === 0 ? "agent:ops-bot" : "automation",
      });
    }

    // --- 4) design-bot: 1 active + 4 inactive chats started by me ---
    sessions.push({
      agent: "design-bot",
      id: "design-active-await",
      title: "Design active awaiting review",
      lastActivity: now - 10 * min,
      launchedBy: "human",
    });
    awaits.push({
      id: "aw-design-1",
      agent: "design-bot",
      conv: "design-active-await",
    });
    for (let i = 1; i <= 4; i += 1) {
      sessions.push({
        agent: "design-bot",
        id: `design-me-${i}`,
        title: `Design my chat ${i}`,
        lastActivity: now - (i + 1) * hour,
        launchedBy: "human",
      });
    }
    sessions.push({
      agent: "design-bot",
      id: "design-hidden",
      title: "Design hidden chat",
      lastActivity: now - 20 * min,
      hidden: true,
      launchedBy: "human",
    });
    sessions.push({
      agent: "design-bot",
      id: "design-automation",
      title: "Design automated run",
      lastActivity: now - 15 * min,
      launchedBy: "automation",
    });

    // --- 5) unstarred-helper: 1 recent chat started by me ---
    sessions.push({
      agent: "unstarred-helper",
      id: "unstarred-me-1",
      title: "Unstarred helper started by me",
      lastActivity: now - 30 * min,
      launchedBy: "human",
    });

    await seedStore(adi.storeDir, { sessions, awaits, questions });

    // Configure starred agents and three folders ("dirs"): Local (source), Ops (manual), Design (project).
    const cfgRes = await adi.api("/api/user/me/config", {
      featured_agents: ["ops-bot", "design-bot"],
      seen_find_agent: true,
      chat_folders: [
        {
          id: "local",
          name: "Local",
          icon: "folder",
          include_sources: ["local"],
          include_types: [],
          include_projects: [],
          include_items: [],
          exclude_items: [],
          order: [],
        },
        {
          id: "ops",
          name: "Ops",
          icon: "server",
          include_sources: [],
          include_types: [],
          include_projects: [],
          include_items: ["agent:ops-bot"],
          exclude_items: [],
          order: [],
        },
        {
          id: "design",
          name: "Design",
          icon: "code",
          include_sources: [],
          include_types: [],
          include_projects: ["design"],
          include_items: [],
          exclude_items: [],
          order: [],
        },
      ],
    });
    expect(cfgRes.status).toBe(200);

    await page.goto(`${adi.origin}/chats`);
    const sidebar = page.locator('[data-slot="app-chat-sidebar"]');
    const recentList = sidebar.locator('[data-slot="app-active-threads"]');
    const tabs = sidebar.locator('[data-slot="chat-folder-tabs"]');

    await expect(sidebar).toBeVisible();
    await expect(recentList).toBeVisible();
    await expect(tabs.getByRole("tab")).toHaveText([/^All/, /^Local/, /^Ops/, /^Design/]);

    // -------------------------------------------------------------------------
    // A) "All" tab:
    //    - 4 active chats started by me at the top (ops pending question, ops newest await,
    //      design await, ops older await) + at least 15 inactive chats started by me (>= 19 rows)
    //    - Includes chat started by me on unstarred-helper
    //    - Excludes all hidden chats and all automation / subagent / other-human / unattributed runs
    // -------------------------------------------------------------------------
    const expectedAllActiveTop = [
      "ops-active-question",
      "ops-active-await-new",
      "design-active-await",
      "ops-active-await-old",
    ];
    await expect
      .poll(async () => (await readRecentThreadRows(page)).length)
      .toBeGreaterThanOrEqual(15 + expectedAllActiveTop.length);

    const allRows = await readRecentThreadRows(page);
    const allIds = allRows.map((row) => row.runId);

    // Top 4 must be the 4 active chats in priority + recency order.
    expect(allIds.slice(0, expectedAllActiveTop.length)).toEqual(expectedAllActiveTop);
    expect(allRows[0]?.text).toContain("Waiting for answer");
    expect(allRows[1]?.text).toContain("Waiting");
    expect(allRows[2]?.text).toContain("Waiting");
    expect(allRows[3]?.text).toContain("Waiting");

    // Started by me on an unstarred agent must be shown.
    expect(allIds).toContain("unstarred-me-1");

    // Hidden chats must NEVER appear.
    for (const hiddenId of [
      "ops-hidden-recent",
      "ops-hidden-awaiting",
      "ops-hidden-older",
      "design-hidden",
    ]) {
      expect(allIds).not.toContain(hiddenId);
    }

    // Automation, subagent, other human, and unattributed chats must NEVER appear.
    for (const nonMeId of [
      "ops-automation-recent",
      "ops-subagent-awaiting",
      "ops-other-human",
      "ops-other-machine",
      "ops-unattributed",
      "design-automation",
      "subagent-burst-01",
      "subagent-burst-20",
    ]) {
      expect(allIds).not.toContain(nonMeId);
    }
    expect(allRows.every((row) => row.agent !== "subagent-worker")).toBe(true);
    await assertNoLayoutOverflow(page, "Recent chats on All tab");

    // -------------------------------------------------------------------------
    // B) "Local" folder tab (source-filtered dir):
    //    - Mirrors the Local folder in production: must still load >= 15 inactive + 4 active chats
    //      and never be starved by the 20 subagent-worker bursts.
    // -------------------------------------------------------------------------
    await tabs.getByRole("tab", { name: "Local" }).click();
    await expect
      .poll(async () => (await readRecentThreadRows(page)).length)
      .toBeGreaterThanOrEqual(15 + expectedAllActiveTop.length);

    const localRows = await readRecentThreadRows(page);
    const localIds = localRows.map((row) => row.runId);
    expect(localIds.slice(0, expectedAllActiveTop.length)).toEqual(expectedAllActiveTop);
    expect(localIds).toContain("unstarred-me-1");
    expect(localRows.every((row) => row.agent !== "subagent-worker")).toBe(true);
    expect(localIds).not.toContain("ops-hidden-recent");
    expect(localIds).not.toContain("ops-automation-recent");

    // -------------------------------------------------------------------------
    // C) "Ops" folder tab (agent-filtered dir):
    //    - Only ops-bot chats
    //    - 3 active ops-bot chats at the top + at least 15 inactive ops-bot chats (>= 18 rows)
    //    - Zero design-bot / unstarred-helper / hidden / non-me chats
    //    - "Load more chats" loads remaining older ops-bot chats (21 total) without leaking hidden/non-me
    // -------------------------------------------------------------------------
    await tabs.getByRole("tab", { name: "Ops" }).click();
    const expectedOpsActiveTop = [
      "ops-active-question",
      "ops-active-await-new",
      "ops-active-await-old",
    ];
    await expect
      .poll(async () => {
        const rows = await readRecentThreadRows(page);
        return (
          rows.length >= 15 + expectedOpsActiveTop.length &&
          rows.every((row) => row.agent === "ops-bot")
        );
      })
      .toBe(true);

    const opsRows = await readRecentThreadRows(page);
    const opsIds = opsRows.map((row) => row.runId);
    expect(opsRows.length).toBeGreaterThanOrEqual(15 + expectedOpsActiveTop.length);
    expect(opsRows.every((row) => row.agent === "ops-bot")).toBe(true);
    expect(opsIds.slice(0, expectedOpsActiveTop.length)).toEqual(expectedOpsActiveTop);

    // Inactive rows after the 3 active chats are newest-first (ops-me-01 .. ops-me-15).
    const expectedFirst15OpsInactive = Array.from(
      { length: 15 },
      (_, idx) => `ops-me-${String(idx + 1).padStart(2, "0")}`,
    );
    expect(opsIds.slice(expectedOpsActiveTop.length, expectedOpsActiveTop.length + 15)).toEqual(
      expectedFirst15OpsInactive,
    );

    // Load more chats brings in the remaining 3 older ops-bot chats (ops-me-16..18) and never leaks
    // hidden or non-me chats.
    const loadMoreBtn = recentList.getByRole("button", { name: "Load more chats" });
    if (await loadMoreBtn.isVisible()) {
      await loadMoreBtn.click();
    }
    await expect
      .poll(async () => (await readRecentThreadRows(page)).length)
      .toBe(expectedOpsActiveTop.length + 18);

    const opsExpandedIds = (await readRecentThreadRows(page)).map((row) => row.runId);
    expect(opsExpandedIds).toContain("ops-me-18");
    for (const forbidden of [
      "ops-hidden-recent",
      "ops-hidden-awaiting",
      "ops-hidden-older",
      "ops-automation-recent",
      "ops-subagent-awaiting",
      "ops-other-human",
      "ops-other-machine",
      "ops-unattributed",
      "design-active-await",
      "design-me-1",
      "unstarred-me-1",
    ]) {
      expect(opsExpandedIds).not.toContain(forbidden);
    }

    // -------------------------------------------------------------------------
    // D) "Design" folder tab (project-filtered dir):
    //    - Only design-bot chats (1 active + 4 inactive = 5 total), no ops-bot / hidden / automation
    // -------------------------------------------------------------------------
    await tabs.getByRole("tab", { name: "Design" }).click();
    await expect
      .poll(async () => (await readRecentThreadRows(page)).map((row) => row.runId))
      .toEqual(["design-active-await", "design-me-1", "design-me-2", "design-me-3", "design-me-4"]);

    // -------------------------------------------------------------------------
    // E) Hiding a visible chat from the Recent list removes it immediately and across reload
    // -------------------------------------------------------------------------
    const hideDesign1 = recentList.locator(
      '[data-slot="app-conversation-hide"][data-run="design-me-1"]',
    );
    await hideDesign1.click({ force: true });
    await expect
      .poll(async () => (await readRecentThreadRows(page)).map((row) => row.runId))
      .toEqual(["design-active-await", "design-me-2", "design-me-3", "design-me-4"]);

    await page.reload();
    await expect(recentList).toBeVisible();
    await expect
      .poll(async () => (await readRecentThreadRows(page)).map((row) => row.runId))
      .toEqual(["design-active-await", "design-me-2", "design-me-3", "design-me-4"]);
  });
});
