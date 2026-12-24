import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Agent, Conversation } from "./app-chat";
import { appContextHref, computeAppProgressContext } from "./app-context";
import type { KnowledgeBaseDto } from "./knowledge";
import type { SettingsProject } from "./settings-api";
import type { TaskBodies, TaskRow } from "./tasks";

function makeTask(id: string, overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id,
    title: `Task ${id}`,
    status: "open",
    effective: "ready",
    children_total: 0,
    children_open: 0,
    created_at: 100,
    updated_at: 100,
    ...overrides,
  };
}

function makeConv(runId: string, overrides: Partial<Conversation> = {}): Conversation {
  return {
    agent: "coder",
    runId,
    title: `Run ${runId}`,
    message: "",
    running: false,
    lastActivity: 1000,
    answerable: true,
    interactive: false,
    starred: false,
    hidden: false,
    ...overrides,
  };
}

describe("app-context progress aggregation", () => {
  it("builds canonical app context hrefs", () => {
    assert.equal(appContextHref("nosh"), "/apps/nosh");
    assert.equal(appContextHref("nosh", "hetzner-nosh"), "/apps/nosh?node=hetzner-nosh");
  });

  it("aggregates project hierarchy tasks, running/recent conversations, and knowledge bases", () => {
    const projects: SettingsProject[] = [
      { id: "nosh", name: "Nosh" },
      { id: "nosh-ui", name: "Nosh UI", parent: "nosh" },
      { id: "other", name: "Other" },
    ];
    const tasks: TaskRow[] = [
      makeTask("N-1", { project: "nosh", status: "done", effective: "done", updated_at: 200 }),
      makeTask("N-2", { project: "nosh-ui", status: "open", effective: "ready", updated_at: 300 }),
      makeTask("N-3", { project: "nosh", status: "open", effective: "blocked", updated_at: 250 }),
      makeTask("N-4", {
        title: "Check [[adi:app:nosh|Nosh]] perf",
        status: "done",
        effective: "done",
        updated_at: 260,
      }),
      makeTask("O-1", { project: "other", status: "open", effective: "ready" }),
    ];
    const agents: Agent[] = [
      { name: "nosh-dev", project: "nosh", running: true, runnable: true },
      { name: "general", running: false, runnable: true },
    ];
    const conversations: Conversation[] = [
      makeConv("r-running", {
        agent: "nosh-dev",
        running: true,
        lastActivity: 5000,
        title: "Building dashboard",
      }),
      makeConv("r-mention", {
        agent: "general",
        running: false,
        lastActivity: 4000,
        message: "[[adi:app:nosh|Nosh]] inspect layout",
      }),
      makeConv("r-task", {
        agent: "general",
        running: false,
        lastActivity: 3000,
        message: "Working on N-2",
      }),
      makeConv("r-other", {
        agent: "general",
        running: false,
        lastActivity: 9000,
        message: "Unrelated chat",
      }),
    ];
    const knowledgeBases: KnowledgeBaseDto[] = [
      {
        id: "project:nosh/docs",
        level: "project",
        owner: "nosh",
        name: "docs",
        provider: "local",
        description: "",
        memory: false,
        notes: 7,
        embedded: 7,
        stale: 0,
        created_at: 0,
        updated_at: 0,
      },
      {
        id: "project:other/docs",
        level: "project",
        owner: "other",
        name: "docs",
        provider: "local",
        description: "",
        memory: false,
        notes: 3,
        embedded: 3,
        stale: 0,
        created_at: 0,
        updated_at: 0,
      },
    ];

    const ctx = computeAppProgressContext({
      app: { id: "nosh", name: "Nosh", project: "nosh", host: "nosh.adi" },
      projects,
      tasks,
      conversations,
      agents,
      knowledgeBases,
    });

    assert.equal(ctx.primaryProject?.id, "nosh");
    assert.equal(ctx.tasks.total, 4);
    assert.equal(ctx.tasks.done, 2);
    assert.equal(ctx.tasks.open, 1);
    assert.equal(ctx.tasks.blocked, 1);
    assert.equal(ctx.tasks.percent, 50);
    assert.equal(ctx.runningConversations.length, 1);
    assert.equal(ctx.runningConversations[0].runId, "r-running");
    assert.equal(ctx.recentConversations.length, 2);
    assert.equal(ctx.knowledgeBases.length, 1);
    assert.equal(ctx.totalNotes, 7);
    assert.equal(ctx.preferredAgent, "nosh-dev");
  });

  it("finds a task that refers to the app only in details its list left out", () => {
    const found = (taskBodies?: TaskBodies) =>
      computeAppProgressContext({
        app: { id: "nosh", name: "Nosh" },
        projects: [],
        tasks: [makeTask("N-1"), makeTask("N-2")],
        taskBodies,
        conversations: [],
        agents: [],
        knowledgeBases: [],
      }).tasks.total;
    assert.equal(found(), 0);
    assert.equal(found({ "N-1": "Speed up [[adi:app:nosh|Nosh]]", "N-2": "" }), 1);
  });
});
