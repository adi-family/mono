/// <reference types="node" />
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { buildSchema, parse, type SelectionSetNode } from "graphql";

import * as generated from "../graphql/generated/graphql";
import { markRemoteGraphqlUnavailable, resetRemoteGraphqlCache } from "./graphql-client";
import {
  addTaskBlocker,
  blockedReasonSummary,
  boardColumnsFor,
  buildTaskIndex,
  canDropTaskInStatus,
  changedTaskFields,
  collectProjectOptions,
  createTask,
  dateInputToUnixSec,
  DEFAULT_ARCHIVED_MAX_AGE_SECS,
  DEFAULT_DONE_MAX_AGE_SECS,
  defaultTaskFilters,
  defaultTaskSort,
  filterTasks,
  filterTasksByDefaultAge,
  focusBreadcrumbs,
  formatRelativeAge,
  formatScheduleRange,
  groupTasksByStatus,
  hasActiveExtraFilters,
  isDefaultStatusFilter,
  isHiddenByDefaultAge,
  isWideStatusViewMode,
  loadTask,
  loadTaskBodies,
  loadTasksWorkspace,
  loadTaskViewMode,
  NO_PROJECT_VALUE,
  removeTaskBlocker,
  saveTaskViewMode,
  toggleStatusFilter,
  toggleTaskSort,
  uiStatusOf,
  UNASSIGNED_VALUE,
  unixSecToDateInput,
  updateTask,
  type TaskBodies,
  type TaskRow,
} from "./tasks";

function makeTask(overrides: Partial<TaskRow> & Pick<TaskRow, "id" | "title">): TaskRow {
  return {
    status: "open",
    effective: "ready",
    children_total: 0,
    children_open: 0,
    blocked_by: [],
    blocks: [],
    blocked_by_open: 0,
    start_at: null,
    due_at: null,
    created_at: 1_700_000_000,
    updated_at: 1_700_000_000,
    ...overrides,
  };
}

test("maps effective status into UI statuses", () => {
  assert.equal(uiStatusOf({ status: "open", effective: "ready" }), "open");
  assert.equal(uiStatusOf({ status: "open", effective: "blocked" }), "blocked");
  assert.equal(uiStatusOf({ status: "done", effective: "done" }), "done");
  assert.equal(uiStatusOf({ status: "archived", effective: "archived" }), "archived");
});

test("builds tree rollups, chat counts, and handles orphan parents", () => {
  const tasks: TaskRow[] = [
    makeTask({ id: "T-1", title: "Parent", effective: "blocked", updated_at: 500 }),
    makeTask({ id: "T-2", title: "Sub 1", parent: "T-1", status: "done", effective: "done" }),
    makeTask({ id: "T-3", title: "Sub 2", parent: "T-1", status: "open", effective: "ready" }),
    makeTask({ id: "T-4", title: "Orphan", parent: "DELETED-9" }),
  ];
  const index = buildTaskIndex(tasks, { "T-1": 4, "T-3": 1 }, { "T-3": ["solver"] });

  const parent = index.enrichedById.get("T-1")!;
  assert.equal(parent.hasSubs, true);
  assert.equal(parent.subsTotal, 2);
  assert.equal(parent.subsDone, 1);
  assert.equal(parent.subsOpen, 1);
  assert.equal(parent.subsPct, 50);
  assert.equal(parent.subsLabel, "1/2");
  assert.equal(parent.chats, 4);
  assert.deepEqual(parent.runningAgents, []);
  assert.deepEqual(index.enrichedById.get("T-3")!.runningAgents, ["solver"]);

  const roots = index.childrenByParent.get(null) ?? [];
  assert.deepEqual(
    roots.map((t) => t.id),
    ["T-1", "T-4"],
  );
});

test("builds focus breadcrumbs from root to focused task and guards cycles", () => {
  const tasks: TaskRow[] = [
    makeTask({ id: "T-1", title: "Root" }),
    makeTask({ id: "T-2", title: "Mid", parent: "T-1" }),
    makeTask({ id: "T-3", title: "Leaf", parent: "T-2" }),
  ];
  const index = buildTaskIndex(tasks);
  assert.deepEqual(
    focusBreadcrumbs("T-3", index.byId).map((t) => t.id),
    ["T-1", "T-2", "T-3"],
  );
  assert.deepEqual(focusBreadcrumbs(null, index.byId), []);

  const cyclic = new Map<string, TaskRow>([
    ["A", makeTask({ id: "A", title: "A", parent: "B" })],
    ["B", makeTask({ id: "B", title: "B", parent: "A" })],
  ]);
  assert.deepEqual(
    focusBreadcrumbs("A", cyclic).map((t) => t.id),
    ["B", "A"],
  );
});

test("filters by project, status, focus, assignee, subtasks, conversations, and search", () => {
  const now = 1_700_010_000;
  const tasks: TaskRow[] = [
    makeTask({
      id: "BILL-1",
      title: "Migrate billing webhooks",
      project: "billing",
      effective: "blocked",
      assignee: "ihor",
      updated_at: now - 120,
    }),
    makeTask({
      id: "BILL-2",
      title: "Write DB migration",
      project: "billing",
      parent: "BILL-1",
      effective: "ready",
      assignee: "ihor",
      updated_at: now - 300,
    }),
    makeTask({
      id: "DATA-1",
      title: "Weekly churn report",
      project: "data",
      effective: "ready",
      assignee: "viacheslav",
      tag: "weekly",
      updated_at: now - 4000,
    }),
    makeTask({
      id: "t1",
      title: "Projectless done task",
      status: "done",
      effective: "done",
      updated_at: now - 90000,
    }),
  ];
  const index = buildTaskIndex(tasks, { "BILL-1": 3, "BILL-2": 1 });

  const allStatusFilters = { ...defaultTaskFilters, statuses: [] };

  // Default filter selects Open status only.
  assert.deepEqual(defaultTaskFilters.statuses, ["open"]);
  assert.equal(isDefaultStatusFilter(defaultTaskFilters.statuses), true);
  assert.equal(hasActiveExtraFilters(defaultTaskFilters), false);
  assert.equal(hasActiveExtraFilters(allStatusFilters), true);

  const defaultTop = filterTasks(index, null, defaultTaskFilters, now);
  assert.deepEqual(
    defaultTop.tasks.map((t) => t.row.id),
    ["DATA-1"],
  );
  assert.deepEqual(defaultTop.counts, { all: 3, open: 1, blocked: 1, done: 1, archived: 0 });

  const top = filterTasks(index, null, allStatusFilters, now);
  assert.deepEqual(
    top.tasks.map((t) => t.row.id),
    ["BILL-1", "DATA-1", "t1"],
  );
  assert.deepEqual(top.counts, { all: 3, open: 1, blocked: 1, done: 1, archived: 0 });

  const focused = filterTasks(index, "BILL-1", allStatusFilters, now);
  assert.deepEqual(
    focused.tasks.map((t) => t.row.id),
    ["BILL-2"],
  );
  assert.equal(focused.counts.open, 1);

  const searched = filterTasks(index, null, { ...allStatusFilters, search: "db migration" }, now);
  assert.equal(searched.searchingAllLevels, true);
  assert.deepEqual(
    searched.tasks.map((t) => t.row.id),
    ["BILL-2"],
  );

  assert.deepEqual(
    filterTasks(index, null, { ...allStatusFilters, project: NO_PROJECT_VALUE }, now).tasks.map(
      (t) => t.row.id,
    ),
    ["t1"],
  );
  assert.deepEqual(
    filterTasks(index, null, { ...allStatusFilters, assignee: UNASSIGNED_VALUE }, now).tasks.map(
      (t) => t.row.id,
    ),
    ["t1"],
  );
  assert.deepEqual(
    filterTasks(index, null, { ...allStatusFilters, updated: "1h" }, now).tasks.map(
      (t) => t.row.id,
    ),
    ["BILL-1"],
  );
  assert.deepEqual(
    filterTasks(index, null, { ...allStatusFilters, hasSubtasks: "yes" }, now).tasks.map(
      (t) => t.row.id,
    ),
    ["BILL-1"],
  );
  assert.deepEqual(
    filterTasks(index, null, { ...allStatusFilters, hasConversations: "yes" }, now).tasks.map(
      (t) => t.row.id,
    ),
    ["BILL-1"],
  );
  assert.deepEqual(
    filterTasks(index, null, { ...allStatusFilters, tag: "weekly" }, now).tasks.map(
      (t) => t.row.id,
    ),
    ["DATA-1"],
  );

  // Multi-select statuses: combining open + blocked matches both while keeping all status counts intact.
  const multi = filterTasks(
    index,
    null,
    { ...defaultTaskFilters, statuses: ["open", "blocked"] },
    now,
  );
  assert.deepEqual(
    multi.tasks.map((t) => t.row.id),
    ["BILL-1", "DATA-1"],
  );
  assert.deepEqual(multi.counts, { all: 3, open: 1, blocked: 1, done: 1, archived: 0 });

  assert.deepEqual(toggleStatusFilter([], "open"), ["open"]);
  assert.deepEqual(toggleStatusFilter(["open"], "blocked"), ["open", "blocked"]);
  assert.deepEqual(toggleStatusFilter(["open", "blocked"], "open"), ["blocked"]);
  assert.deepEqual(toggleStatusFilter(["blocked"], "blocked"), []);

  // Column sorting
  assert.deepEqual(toggleTaskSort(defaultTaskSort, "updated"), {
    column: "updated",
    direction: "asc",
  });
  assert.deepEqual(toggleTaskSort(defaultTaskSort, "task"), {
    column: "task",
    direction: "asc",
  });
  assert.deepEqual(toggleTaskSort(defaultTaskSort, "chats"), {
    column: "chats",
    direction: "desc",
  });
  assert.deepEqual(
    filterTasks(index, null, allStatusFilters, now, {
      column: "task",
      direction: "asc",
    }).tasks.map((t) => t.row.id),
    ["BILL-1", "t1", "DATA-1"],
  );
  assert.deepEqual(
    filterTasks(index, null, allStatusFilters, now, {
      column: "updated",
      direction: "asc",
    }).tasks.map((t) => t.row.id),
    ["t1", "DATA-1", "BILL-1"],
  );
  assert.deepEqual(
    filterTasks(index, null, allStatusFilters, now, {
      column: "subtasks",
      direction: "desc",
    }).tasks.map((t) => t.row.id),
    ["BILL-1", "DATA-1", "t1"],
  );

  // Board helpers: column derivation, grouping, and drag-and-drop guards.
  assert.deepEqual(boardColumnsFor([], 0), ["open", "blocked", "done"]);
  assert.deepEqual(boardColumnsFor([], 2), ["open", "blocked", "done", "archived"]);
  assert.deepEqual(boardColumnsFor(["done", "open"], 2), ["open", "done"]);

  const grouped = groupTasksByStatus(top.tasks);
  assert.deepEqual(
    grouped.open.map((t) => t.row.id),
    ["DATA-1"],
  );
  assert.deepEqual(
    grouped.blocked.map((t) => t.row.id),
    ["BILL-1"],
  );
  assert.deepEqual(
    grouped.done.map((t) => t.row.id),
    ["t1"],
  );
  assert.deepEqual(grouped.archived, []);

  assert.equal(canDropTaskInStatus("open", "done"), true);
  assert.equal(canDropTaskInStatus("done", "open"), true);
  assert.equal(canDropTaskInStatus("open", "archived"), true);
  assert.equal(canDropTaskInStatus("open", "blocked"), false);
  assert.equal(canDropTaskInStatus("done", "done"), false);
});

test("collects hierarchical project options, filters project subtrees, and formats relative ages", () => {
  const projects = [
    { id: "adi", name: "ADI", parent: null },
    { id: "adi-design", name: "ADI Design", parent: "adi" },
    { id: "adi-tokens", name: "Tokens", parent: "adi-design" },
    { id: "growth", name: "Growth", parent: null },
  ];
  const tasks = [
    makeTask({ id: "A-1", title: "Root ADI task", project: "adi" }),
    makeTask({ id: "AD-1", title: "Subproject task", project: "adi-design" }),
    makeTask({ id: "AT-1", title: "Grandchild task", project: "adi-tokens" }),
    makeTask({ id: "G-1", title: "Growth task", project: "growth" }),
    makeTask({ id: "t1", title: "No project task" }),
  ];

  const options = collectProjectOptions(tasks, projects);
  assert.deepEqual(
    options.map((o) => ({
      value: o.value,
      label: o.label,
      pathLabel: o.pathLabel,
      depth: o.depth,
    })),
    [
      { value: "all", label: "All projects", pathLabel: "All projects", depth: 0 },
      { value: "adi", label: "ADI", pathLabel: "ADI", depth: 0 },
      { value: "adi-design", label: "ADI Design", pathLabel: "ADI / ADI Design", depth: 1 },
      { value: "adi-tokens", label: "Tokens", pathLabel: "ADI / ADI Design / Tokens", depth: 2 },
      { value: "growth", label: "Growth", pathLabel: "Growth", depth: 0 },
      { value: NO_PROJECT_VALUE, label: "No project", pathLabel: "No project", depth: 0 },
    ],
  );

  // Filtering by a parent project includes tasks in its subprojects too.
  const idx = buildTaskIndex(tasks);
  assert.deepEqual(
    filterTasks(
      idx,
      null,
      { ...defaultTaskFilters, project: "adi" },
      1_700_000_000,
      defaultTaskSort,
      projects,
    ).tasks.map((t) => t.row.id),
    ["A-1", "AD-1", "AT-1"],
  );
  assert.deepEqual(
    filterTasks(
      idx,
      null,
      { ...defaultTaskFilters, project: "adi-design" },
      1_700_000_000,
      defaultTaskSort,
      projects,
    ).tasks.map((t) => t.row.id),
    ["AD-1", "AT-1"],
  );

  const nowMs = 1_700_000_000_000;
  assert.equal(formatRelativeAge(1_700_000_000 - 20, nowMs), "now");
  assert.equal(formatRelativeAge(1_700_000_000 - 180, nowMs), "3m");
  assert.equal(formatRelativeAge(1_700_000_000 - 7200, nowMs), "2h");
  assert.equal(formatRelativeAge(1_700_000_000 - 172800, nowMs), "2d");
});

test("an edit form gives only the fields that differ from the row it was filled from", () => {
  const opened = makeTask({
    id: "T-1",
    title: "Fix teh typo",
    details: "  Steps:\r\n1. Read",
    assignee: "a,b",
    tag: "v1",
    parent: "T-9",
  });
  // What the fields hold when each has been entered and left again.
  const form = {
    title: "Fix teh typo",
    details: "  Steps:\n1. Read",
    assignee: "a, b",
    tag: "v1",
    cwd: "",
    parent: "T-9",
  };
  assert.deepEqual(changedTaskFields(opened, form), {});
  assert.deepEqual(changedTaskFields(opened, { ...form, title: " Fix the typo " }), {
    title: "Fix the typo",
  });
  assert.deepEqual(changedTaskFields(opened, { ...form, tag: "", assignee: "", parent: " " }), {
    tag: "",
    assignee: "",
    parent: "",
  });
  assert.deepEqual(
    changedTaskFields(opened, { ...form, details: "Done", assignee: "b, a", cwd: "~/repo" }),
    { details: "Done", assignee: "b, a", cwd: "~/repo" },
  );

  // `blocked_by` diffing: ignores order, sends sorted array when changed, sends [] when cleared.
  const blocked = makeTask({ id: "T-2", title: "Blocked", blocked_by: ["T-1", "T-3"] });
  assert.deepEqual(
    changedTaskFields(blocked, {
      ...form,
      title: "Blocked",
      details: "",
      assignee: "",
      tag: "",
      parent: "",
      blocked_by: ["T-3", "T-1"],
    }),
    {},
  );
  assert.deepEqual(
    changedTaskFields(blocked, {
      ...form,
      title: "Blocked",
      details: "",
      assignee: "",
      tag: "",
      parent: "",
      blocked_by: ["T-4", "T-1"],
    }),
    {
      blocked_by: ["T-1", "T-4"],
    },
  );
  assert.deepEqual(
    changedTaskFields(blocked, {
      ...form,
      title: "Blocked",
      details: "",
      assignee: "",
      tag: "",
      parent: "",
      blocked_by: [],
    }),
    {
      blocked_by: [],
    },
  );
});

test("blockedReasonSummary describes open blockers, open subtasks, or both", () => {
  assert.equal(blockedReasonSummary({ uiStatus: "open", subsOpen: 0, blockedByOpen: 0 }), null);
  assert.equal(
    blockedReasonSummary({ uiStatus: "blocked", subsOpen: 0, blockedByOpen: 1 }),
    "Blocked by 1 open blocker",
  );
  assert.equal(
    blockedReasonSummary({ uiStatus: "blocked", subsOpen: 2, blockedByOpen: 0 }),
    "Blocked by 2 open subtasks",
  );
  assert.equal(
    blockedReasonSummary({ uiStatus: "blocked", subsOpen: 1, blockedByOpen: 2 }),
    "Blocked by 2 open blockers and 1 open subtask",
  );
});

test("loadTasksWorkspace fetches tasks, conversation counts, and projects in one GraphQL call", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const calls: Array<{ url: string; query: string }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { query: string };
    calls.push({ url: String(input), query: body.query });
    return new Response(
      JSON.stringify({
        data: {
          tasks: [
            {
              id: "T-1",
              title: "Migrate tasks page",
              details: null,
              status: "open",
              effective: "ready",
              project: "adi",
              cwd: null,
              parent: null,
              blockedBy: ["T-0"],
              blocks: ["T-2"],
              tag: null,
              assignee: null,
              childrenTotal: 0,
              childrenOpen: 0,
              blockedByOpen: 1,
              createdAt: 1_700_000_000,
              updatedAt: 1_700_000_100,
              input: null,
              outputSchema: null,
              result: null,
              giveUpReason: null,
              workflowRun: null,
            },
          ],
          taskConversations: [{ taskId: "T-1", count: 2, runningAgents: ["adi-dev"] }],
          projects: [
            {
              id: "adi",
              name: "ADI",
              description: null,
              parent: null,
              createdAt: 1_700_000_000,
              archivedAt: null,
            },
          ],
        },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const controller = new AbortController();
  const state = await loadTasksWorkspace(undefined)({ signal: controller.signal });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /\/graphql$/);
  assert.match(calls[0]!.query, /query TasksWorkspace/);
  assert.equal(state.tasks.length, 1);
  assert.equal(state.tasks[0]?.id, "T-1");
  assert.deepEqual(state.tasks[0]?.blocked_by, ["T-0"]);
  assert.deepEqual(state.tasks[0]?.blocks, ["T-2"]);
  assert.equal(state.tasks[0]?.blocked_by_open, 1);
  assert.deepEqual(state.counts, { "T-1": 2 });
  assert.deepEqual(state.runningAgents, { "T-1": ["adi-dev"] });
  assert.equal(state.projects[0]?.id, "adi");
});

test("loadTasksWorkspace falls back to LegacyTasksWorkspace when a node lacks runningAgents", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const queries: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.endsWith("/graphql")) {
      return Response.json({ version: "2026.99.0" });
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { query: string };
    queries.push(body.query);
    if (body.query.includes("runningAgents")) {
      return Response.json({
        errors: [{ message: 'Unknown field "runningAgents" on type "TaskConversationCount".' }],
      });
    }
    return Response.json({
      data: {
        tasks: [],
        taskConversations: [{ taskId: "T-1", count: 3 }],
        projects: [],
      },
    });
  }) as typeof fetch;

  const state = await loadTasksWorkspace(undefined)({
    signal: new AbortController().signal,
  });
  assert.equal(queries.length, 2);
  assert.match(queries[0]!, /query TasksWorkspace/);
  assert.match(queries[1]!, /query LegacyTasksWorkspace/);
  assert.deepEqual(state.counts, { "T-1": 3 });
  assert.deepEqual(state.runningAgents, {});
});

test("a document that answers with a list of tasks leaves out what each of them holds", () => {
  const schema = buildSchema(
    readFileSync(new URL("../../schema.graphql", import.meta.url), "utf8"),
  );
  const asked: Record<string, string[]> = {};
  for (const document of Object.values(generated)) {
    if (!(document instanceof generated.TypedDocumentString)) continue;
    const { definitions } = parse(document.toString());
    const fieldsOf = ({ selections }: SelectionSetNode): string[] =>
      selections.flatMap((selection) => {
        if (selection.kind === "Field") return [selection.name.value];
        if (selection.kind === "InlineFragment") return fieldsOf(selection.selectionSet);
        const spread = selection.name.value;
        return definitions.flatMap((definition) =>
          definition.kind === "FragmentDefinition" && definition.name.value === spread
            ? fieldsOf(definition.selectionSet)
            : [],
        );
      });
    for (const definition of definitions) {
      if (definition.kind !== "OperationDefinition") continue;
      const root = schema.getRootType(definition.operation)!.getFields();
      for (const field of definition.selectionSet.selections) {
        if (field.kind !== "Field" || String(root[field.name.value].type) !== "[Task!]!") continue;
        asked[definition.name!.value] = fieldsOf(field.selectionSet!).filter((name) =>
          ["details", "input", "result"].includes(name),
        );
      }
    }
  }
  assert.deepEqual(asked, {
    Tasks: [],
    TasksWorkspace: [],
    LegacyTasksWorkspace: [],
    TaskBodies: ["details"],
    CreateTask: [],
    UpdateTask: [],
    CompleteTask: [],
    ReopenTask: [],
    ArchiveTask: [],
    DeleteTask: [],
    GiveUpTask: [],
    AddTaskBlocker: [],
    RemoveTaskBlocker: [],
  });
});

test("a search looks through the details a list left out, once they are read", () => {
  const index = buildTaskIndex(
    [
      makeTask({ id: "T-1", title: "Rotate the relay key" }),
      makeTask({ id: "T-2", title: "Write the release notes", details: "Mention the harbour" }),
      makeTask({ id: "T-3", title: "Count the containers", details: null }),
    ],
    {},
  );
  const find = (search: string, bodies?: TaskBodies) =>
    filterTasks(
      index,
      null,
      { ...defaultTaskFilters, search },
      undefined,
      defaultTaskSort,
      [],
      bodies,
    ).tasks.map((task) => task.row.id);

  assert.deepEqual(find("lighthouse"), []);
  // What a row holds itself is as new as the row, and the bodies can be older.
  const bodies = { "T-1": "Ask at the Lighthouse", "T-2": "the lighthouse", "T-3": "a lighthouse" };
  assert.deepEqual(find("lighthouse", bodies), ["T-1"]);
  assert.deepEqual(find("harbour", bodies), ["T-2"]);
});

test("a node without GraphQL gives one task, and the details of all, over REST", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
    resetRemoteGraphqlCache();
  });
  markRemoteGraphqlUnavailable("old-box");
  const noted = makeTask({ id: "T-1", title: "Rotate the relay key", details: "Ask first" });
  const done = makeTask({ id: "T-2", title: "Count", details: null, result: { counted: 417 } });
  const requested: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    requested.push(String(input));
    return Response.json({ tasks: [noted, done] });
  }) as typeof fetch;

  const { signal } = new AbortController();
  assert.deepEqual(await loadTask("old-box", "T-2")({ signal }), done);
  assert.equal(await loadTask("old-box", "T-9")({ signal }), null);
  assert.deepEqual(await loadTaskBodies("old-box")({ signal }), { "T-1": "Ask first", "T-2": "" });
  assert.equal(requested.length, 3);
  for (const url of requested) assert.match(url, /\/node\/old-box\/api\/tasks$/);
});

test("older REST nodes without blocker fields default safely to empty lists and zero", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
    resetRemoteGraphqlCache();
  });
  markRemoteGraphqlUnavailable("legacy-box");
  const legacyRow = {
    id: "T-1",
    title: "Legacy task",
    details: "Old node",
    status: "open",
    effective: "ready",
    children_total: 0,
    children_open: 0,
    created_at: 1_700_000_000,
    updated_at: 1_700_000_000,
  };
  globalThis.fetch = (async () => Response.json({ tasks: [legacyRow] })) as typeof fetch;

  const loaded = await loadTask("legacy-box", "T-1")({ signal: new AbortController().signal });
  assert.deepEqual(loaded?.blocked_by, []);
  assert.deepEqual(loaded?.blocks, []);
  assert.equal(loaded?.blocked_by_open, 0);
});

test("blocker mutations map snake_case to GraphQL and fall back to REST", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
    resetRemoteGraphqlCache();
  });

  const gqlCalls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query: string;
      variables: Record<string, unknown>;
    };
    gqlCalls.push(body);
    const op = /\bmutation (\w+)/.exec(body.query)?.[1];
    const key =
      op === "CreateTask"
        ? "createTask"
        : op === "UpdateTask"
          ? "updateTask"
          : op === "AddTaskBlocker"
            ? "addTaskBlocker"
            : "removeTaskBlocker";
    return Response.json({ data: { [key]: [] } });
  }) as typeof fetch;

  await createTask(undefined, { title: "New", blocked_by: ["T-1"] });
  await updateTask(undefined, { id: "T-2", blocked_by: [] });
  await addTaskBlocker(undefined, "T-2", "T-1");
  await removeTaskBlocker(undefined, "T-2", "T-1");

  assert.deepEqual(gqlCalls[0]?.variables, { input: { title: "New", blockedBy: ["T-1"] } });
  assert.deepEqual(gqlCalls[1]?.variables, { input: { id: "T-2", blockedBy: [] } });
  assert.deepEqual(gqlCalls[2]?.variables, { id: "T-2", blockerId: "T-1" });
  assert.deepEqual(gqlCalls[3]?.variables, { id: "T-2", blockerId: "T-1" });

  // REST fallback on an older paired node
  markRemoteGraphqlUnavailable("old-box");
  const restCalls: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    restCalls.push({ url: String(input), body: JSON.parse(String(init?.body ?? "{}")) });
    return Response.json({ tasks: [] });
  }) as typeof fetch;

  await addTaskBlocker("old-box", "T-2", "T-1");
  await removeTaskBlocker("old-box", "T-2", "T-1");
  assert.match(restCalls[0]!.url, /\/node\/old-box\/api\/tasks\/blockers\/add$/);
  assert.deepEqual(restCalls[0]!.body, { id: "T-2", blocker_id: "T-1" });
  assert.match(restCalls[1]!.url, /\/node\/old-box\/api\/tasks\/blockers\/remove$/);
  assert.deepEqual(restCalls[1]!.body, { id: "T-2", blocker_id: "T-1" });
});

test("schedule fields map start_at/due_at (including explicit null clears) and format dates", async (context) => {
  const originalFetch = globalThis.fetch;
  context.after(() => {
    globalThis.fetch = originalFetch;
    resetRemoteGraphqlCache();
  });

  const gqlCalls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      query: string;
      variables: Record<string, unknown>;
    };
    gqlCalls.push(body);
    const op = /\bmutation (\w+)/.exec(body.query)?.[1];
    const key = op === "CreateTask" ? "createTask" : "updateTask";
    return Response.json({ data: { [key]: [] } });
  }) as typeof fetch;

  const startSec = dateInputToUnixSec("2026-12-10")!;
  const dueSec = dateInputToUnixSec("2026-12-15")!;
  assert.equal(unixSecToDateInput(startSec), "2026-12-10");
  assert.equal(unixSecToDateInput(null), "");
  assert.equal(dateInputToUnixSec(""), null);
  assert.ok(formatScheduleRange(startSec, dueSec, startSec * 1000));

  await createTask(undefined, { title: "Scheduled", start_at: startSec, due_at: dueSec });
  await updateTask(undefined, { id: "T-1", start_at: null, due_at: dueSec });
  await updateTask(undefined, { id: "T-1", title: "Renamed" });

  assert.deepEqual(gqlCalls[0]?.variables, {
    input: { title: "Scheduled", startAt: startSec, dueAt: dueSec },
  });
  assert.deepEqual(gqlCalls[1]?.variables, {
    input: { id: "T-1", startAt: null, dueAt: dueSec },
  });
  assert.deepEqual(gqlCalls[2]?.variables, {
    input: { id: "T-1", title: "Renamed" },
  });

  // changedTaskFields omits unchanged dates and sends explicit null when cleared
  const opened = makeTask({ id: "T-1", title: "Task", start_at: startSec, due_at: dueSec });
  assert.deepEqual(
    changedTaskFields(opened, {
      title: "Task",
      details: "",
      tag: "",
      cwd: "",
      parent: "",
      assignee: "",
      start_at: startSec,
      due_at: dueSec,
    }),
    {},
  );
  assert.deepEqual(
    changedTaskFields(opened, {
      title: "Task",
      details: "",
      tag: "",
      cwd: "",
      parent: "",
      assignee: "",
      start_at: null,
      due_at: dueSec,
    }),
    { start_at: null },
  );

  // Gantt view mode persistence and wide-status detection
  assert.equal(isWideStatusViewMode("gantt"), true);
  assert.equal(isWideStatusViewMode("board"), true);
  assert.equal(isWideStatusViewMode("list"), false);
  const items = new Map<string, string>();
  const origWindow = globalThis.window;
  Object.assign(globalThis, {
    window: {
      localStorage: {
        getItem: (k: string) => items.get(k) ?? null,
        setItem: (k: string, v: string) => void items.set(k, v),
      },
    },
  });
  try {
    saveTaskViewMode("gantt");
    assert.equal(loadTaskViewMode(), "gantt");
  } finally {
    Object.assign(globalThis, { window: origWindow });
  }
});

test("default closed-task age filter hides done >30d and archived >7d while preserving active and recent tasks", () => {
  const now = 1_800_000_000;
  const tasks: TaskRow[] = [
    makeTask({
      id: "OPEN-OLD",
      title: "Very old open task",
      status: "open",
      effective: "ready",
      created_at: now - 365 * 86_400,
      updated_at: now - 365 * 86_400,
    }),
    makeTask({
      id: "BLOCKED-OLD",
      title: "Very old blocked task",
      status: "open",
      effective: "blocked",
      created_at: 0,
      updated_at: 0,
    }),
    makeTask({
      id: "DONE-EDGE",
      title: "Done right at 30d boundary",
      status: "done",
      effective: "done",
      updated_at: now - DEFAULT_DONE_MAX_AGE_SECS,
    }),
    makeTask({
      id: "DONE-OLD",
      title: "Done 30d + 1s ago",
      status: "done",
      effective: "done",
      updated_at: now - DEFAULT_DONE_MAX_AGE_SECS - 1,
    }),
    makeTask({
      id: "DONE-FALLBACK-RECENT",
      title: "Done using created_at fallback",
      status: "done",
      effective: "done",
      created_at: now - 5 * 86_400,
      updated_at: 0,
    }),
    makeTask({
      id: "DONE-INVALID",
      title: "Done with zero timestamps",
      status: "done",
      effective: "done",
      created_at: 0,
      updated_at: 0,
    }),
    makeTask({
      id: "ARCH-EDGE",
      title: "Archived right at 7d boundary",
      status: "archived",
      effective: "archived",
      updated_at: now - DEFAULT_ARCHIVED_MAX_AGE_SECS,
    }),
    makeTask({
      id: "ARCH-OLD",
      title: "Archived 7d + 1s ago",
      status: "archived",
      effective: "archived",
      updated_at: now - DEFAULT_ARCHIVED_MAX_AGE_SECS - 1,
    }),
    makeTask({
      id: "ARCH-INVALID",
      title: "Archived with zero timestamps",
      status: "archived",
      effective: "archived",
      created_at: 0,
      updated_at: 0,
    }),
  ];

  // Unit checks on isHiddenByDefaultAge
  assert.equal(isHiddenByDefaultAge(tasks[0], now), false);
  assert.equal(isHiddenByDefaultAge(tasks[1], now), false);
  assert.equal(isHiddenByDefaultAge(tasks[2], now), false);
  assert.equal(isHiddenByDefaultAge(tasks[3], now), true);
  assert.equal(isHiddenByDefaultAge(tasks[4], now), false);
  assert.equal(isHiddenByDefaultAge(tasks[5], now), true);
  assert.equal(isHiddenByDefaultAge(tasks[6], now), false);
  assert.equal(isHiddenByDefaultAge(tasks[7], now), true);
  assert.equal(isHiddenByDefaultAge(tasks[8], now), true);

  // Shared list helper filterTasksByDefaultAge
  const defaultList = filterTasksByDefaultAge(tasks, { nowSec: now });
  assert.deepEqual(
    defaultList.visible.map((t) => t.id),
    ["OPEN-OLD", "BLOCKED-OLD", "DONE-EDGE", "DONE-FALLBACK-RECENT", "ARCH-EDGE"],
  );
  assert.equal(defaultList.hiddenCount, 4);

  const revealedList = filterTasksByDefaultAge(tasks, { showOlderClosed: true, nowSec: now });
  assert.equal(revealedList.visible.length, tasks.length);
  assert.equal(revealedList.hiddenCount, 0);

  // filterTasks applies the rule by default and reports accurate visible counts + hiddenOlderCounts
  const index = buildTaskIndex(tasks);
  const allStatuses = { ...defaultTaskFilters, statuses: [] };
  const filteredDefault = filterTasks(index, null, allStatuses, now);
  assert.deepEqual(filteredDefault.tasks.map((t) => t.row.id).sort(), [
    "ARCH-EDGE",
    "BLOCKED-OLD",
    "DONE-EDGE",
    "DONE-FALLBACK-RECENT",
    "OPEN-OLD",
  ]);
  assert.deepEqual(filteredDefault.counts, {
    all: 5,
    open: 1,
    blocked: 1,
    done: 2,
    archived: 1,
  });
  assert.deepEqual(filteredDefault.hiddenOlderCounts, {
    all: 4,
    done: 2,
    archived: 2,
  });

  // Opt-in override reveals all older done and archived tasks
  const filteredAll = filterTasks(index, null, { ...allStatuses, showOlderClosed: true }, now);
  assert.equal(filteredAll.tasks.length, tasks.length);
  assert.deepEqual(filteredAll.counts, {
    all: 9,
    open: 1,
    blocked: 1,
    done: 4,
    archived: 3,
  });
  assert.deepEqual(filteredAll.hiddenOlderCounts, { all: 0, done: 0, archived: 0 });

  // hasActiveExtraFilters treats showOlderClosed: false as clean default, true as active
  assert.equal(hasActiveExtraFilters(defaultTaskFilters), false);
  assert.equal(hasActiveExtraFilters({ ...defaultTaskFilters, showOlderClosed: true }), true);
});
