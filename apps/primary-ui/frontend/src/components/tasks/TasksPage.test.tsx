/// <reference types="node" />
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { buildSchema, graphql } from "graphql";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { dateInputToUnixSec, DAY_SECONDS, startOfLocalDaySec } from "../../lib/tasks";
import { setTasksSource, setTasksSources } from "../../lib/tasks-source";
import { Tasks } from "../../pages/Tasks";

const schema = buildSchema(
  readFileSync(new URL("../../../schema.graphql", import.meta.url), "utf8"),
);

interface StoredTask {
  id: string;
  title: string;
  details?: string;
  parent?: string | null;
  assignee?: string;
  result?: unknown;
  status?: "open" | "done" | "archived";
  blockedBy?: string[];
  startAt?: number | null;
  dueAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
}

interface ServerTaskRow {
  id: string;
  title: string;
  details?: string;
  parent?: string | null;
  assignee?: string;
  result?: unknown;
  status: string;
  effective: string;
  blockedBy: string[];
  blocks: string[];
  childrenTotal: number;
  childrenOpen: number;
  blockedByOpen: number;
  startAt: number | null;
  dueAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface StoredTaskConversationCount {
  taskId: string;
  count: number;
  runningAgents: string[];
}

/** A node's task store behind `/api/graphql`, which answers with the fields it is asked for. */
class FakeServer {
  readonly answers: { operation: string; body: string }[] = [];
  private asked = 0;
  private readonly held = new Map<string, Promise<string | undefined>>();
  private readonly tasks: ServerTaskRow[];
  private readonly conversationCounts: StoredTaskConversationCount[];

  constructor(tasks: StoredTask[], conversationCounts: StoredTaskConversationCount[] = []) {
    this.tasks = tasks.map((task) => ({
      status: "open",
      effective:
        task.status === "done" ? "done" : task.status === "archived" ? "archived" : "ready",
      blockedBy: [...(task.blockedBy ?? [])].sort(),
      blocks: [],
      childrenTotal: 0,
      childrenOpen: 0,
      blockedByOpen: 0,
      startAt: task.startAt ?? null,
      dueAt: task.dueAt ?? null,
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
      ...task,
    }));
    this.recomputeDependencies();
    this.conversationCounts = conversationCounts;
  }

  private recomputeDependencies() {
    const byId = new Map(this.tasks.map((task) => [task.id, task]));
    const blocksMap = new Map<string, string[]>();
    const childrenMap = new Map<string, ServerTaskRow[]>();
    for (const task of this.tasks) {
      task.blockedBy = [...new Set(task.blockedBy)].sort();
      for (const blockerId of task.blockedBy) {
        const list = blocksMap.get(blockerId) ?? [];
        list.push(task.id);
        blocksMap.set(blockerId, list);
      }
      if (task.parent) {
        const kids = childrenMap.get(task.parent) ?? [];
        kids.push(task);
        childrenMap.set(task.parent, kids);
      }
    }
    for (const task of this.tasks) {
      const kids = childrenMap.get(task.id) ?? [];
      task.childrenTotal = kids.length;
      task.childrenOpen = kids.filter((k) => k.status === "open").length;
      task.blocks = (blocksMap.get(task.id) ?? []).sort();
      task.blockedByOpen = task.blockedBy.filter(
        (blockerId) => byId.get(blockerId)?.status === "open",
      ).length;
      if (task.status === "done") task.effective = "done";
      else if (task.status === "archived") task.effective = "archived";
      else task.effective = task.childrenOpen > 0 || task.blockedByOpen > 0 ? "blocked" : "ready";
    }
  }

  private wouldCreateCycle(id: string, blockerId: string): boolean {
    if (id === blockerId) return true;
    const byId = new Map(this.tasks.map((task) => [task.id, task]));
    const stack = [blockerId];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === id) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of byId.get(current)?.blockedBy ?? []) {
        stack.push(next);
      }
    }
    return false;
  }

  /** Keeps the answers to `operation` back until the returned function is called. */
  hold(operation: string): (failure?: string) => Promise<void> {
    let release!: (failure?: string) => void;
    this.held.set(operation, new Promise((resolve) => (release = resolve)));
    return (failure) => {
      this.held.delete(operation);
      release(failure);
      return this.settle();
    };
  }

  /** Changes a task a minute after its last change, and answers with the list as an action does. */
  change(id: string, changes: object) {
    const task = this.find(id)!;
    Object.assign(task, changes, { updatedAt: task.updatedAt + 60 });
    this.recomputeDependencies();
    return this.tasks;
  }

  private find(id: string) {
    return this.tasks.find((task) => task.id === id);
  }

  private readonly root = {
    agents: () => [],
    projects: () => [],
    taskConversations: () => this.conversationCounts,
    taskDetail: ({ id }: { id: string }) => ({
      id,
      conversations: [],
      activity: [],
      comments: [],
    }),
    tasks: () => this.tasks,
    task: ({ id }: { id: string }) => this.find(id),
    completeTask: ({ id, result }: { id: string; result?: unknown }) =>
      this.change(id, { status: "done", effective: "done", result }),
    updateTask: ({ input: { id, ...changes } }: { input: StoredTask }) => {
      const task = this.find(id)!;
      const nextStart = "startAt" in changes ? (changes.startAt ?? null) : task.startAt;
      const nextDue = "dueAt" in changes ? (changes.dueAt ?? null) : task.dueAt;
      if (nextStart !== null && nextDue !== null && nextStart > nextDue) {
        throw new Error("start_at cannot be after due_at");
      }
      return this.change(id, changes);
    },
    addTaskBlocker: ({ id, blockerId }: { id: string; blockerId: string }) => {
      const task = this.find(id);
      const blocker = this.find(blockerId);
      if (!task || !blocker) throw new Error(`no task with id "${!task ? id : blockerId}"`);
      if (this.wouldCreateCycle(id, blockerId)) {
        throw new Error("adding that blocker would create a dependency cycle");
      }
      return this.change(id, { blockedBy: [...task.blockedBy, blockerId] });
    },
    removeTaskBlocker: ({ id, blockerId }: { id: string; blockerId: string }) => {
      const task = this.find(id);
      if (!task) throw new Error(`no task with id "${id}"`);
      return this.change(id, { blockedBy: task.blockedBy.filter((item) => item !== blockerId) });
    },
    addTaskComment: ({ id, body }: { id: string; body: string }) => {
      // It counts as a change of the task, as it does on a node.
      this.change(id, {});
      return [{ id: "c1", taskId: id, body, createdAt: 1_700_000_000 }];
    },
  };

  readonly fetch = async (url: string, init?: RequestInit) => {
    this.asked += 1;
    if (!url.endsWith("/graphql")) return Response.json({ error: "not here" }, { status: 404 });
    const { query, variables } = JSON.parse(String(init?.body));
    const operation = /\b(?:query|mutation) (\w+)/.exec(query)![1];
    const answer = await graphql({
      schema,
      source: query,
      rootValue: this.root,
      variableValues: variables,
    });
    const failure = await this.held.get(operation);
    const body = JSON.stringify(failure ? { errors: [{ message: failure }] } : answer);
    this.answers.push({ operation, body });
    return new Response(body, { headers: { "Content-Type": "application/json" } });
  };

  /** Lets go of the event loop until the page has nothing more to ask or to draw. */
  async settle() {
    for (let quiet = 0, asked = this.asked; quiet < 4; quiet += 1) {
      await act(async () => new Promise((resolve) => setTimeout(resolve)));
      if (asked !== this.asked) quiet = 0;
      asked = this.asked;
    }
  }

  asksFor(operation: string) {
    return this.answers.filter((answer) => answer.operation === operation).length;
  }
}

/** As much of a DOM node as React and the composer draw the page with and a test reads back. */
class FakeNode {
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  dataset = {};
  value = "";
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  listeners: { type: string; listener: (event: object) => void }[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    readonly nodeType = 1,
    public nodeValue = "",
  ) {}
  addEventListener(type: string, listener: (event: object) => void) {
    this.listeners.push({ type, listener });
  }
  removeEventListener(type: string, listener: (event: object) => void) {
    this.listeners = this.listeners.filter(
      (entry) => !(entry.type === type && entry.listener === listener),
    );
  }
  setAttribute(name: string, value: string | boolean) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  /** Where a link leads, and in which tab. */
  get href() {
    return new URL(this.attributes.href, "http://app.adi").href;
  }
  get target() {
    return this.attributes.target ?? "";
  }
  /** React names an input this way, and a textarea with the attribute. */
  set name(name: string) {
    this.attributes.name = name;
  }
  focus() {}
  showModal() {}
  close() {}
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = undefined;
  }
  replaceChildren() {}
  get textContent(): string {
    return this.nodeValue + this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.nodeValue = text;
  }
  findAll(matches: (node: FakeNode) => boolean): FakeNode[] {
    return this.childNodes.flatMap((child) => [
      ...(matches(child) ? [child] : []),
      ...child.findAll(matches),
    ]);
  }
  /** A plain click, unless `fields` say otherwise. */
  async click(
    fields: {
      type?: string;
      button?: number;
      metaKey?: boolean;
      clientX?: number;
      clientY?: number;
    } = {},
  ) {
    let stopped = false;
    const event = {
      type: "click",
      target: this,
      button: 0,
      preventDefault() {},
      stopPropagation() {
        stopped = true;
      },
      ...fields,
    };
    await act(async () => {
      for (let at: FakeNode | undefined = this; at && !stopped; at = at.parentNode)
        for (const on of at.listeners) if (on.type === event.type) on.listener(event);
    });
  }
  /** The props React drew the node with: it hears typing only from a real DOM. */
  get props(): Record<string, (event: object) => void> {
    return Object.entries(this).find(([key]) => key.startsWith("__reactProps$"))![1];
  }
}

/** Opens the Tasks page of this machine on `server`. */
async function openTasks(context: TestContext, server: FakeServer, address = "/tasks") {
  const docListeners: { type: string; listener: (event: object) => void }[] = [];
  const document = {
    nodeType: 9,
    addEventListener(type: string, listener: (event: object) => void) {
      docListeners.push({ type, listener });
    },
    removeEventListener(type: string, listener: (event: object) => void) {
      const idx = docListeners.findIndex((e) => e.type === type && e.listener === listener);
      if (idx >= 0) docListeners.splice(idx, 1);
    },
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", 3, text),
    createDocumentFragment: () => new FakeNode(document, "", 11),
  };
  const storageItems = new Map<string, string>();
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      clearTimeout,
      getSelection: () => null,
      localStorage: {
        getItem: (key: string) => storageItems.get(key) ?? null,
        setItem: (key: string, value: string) => void storageItems.set(key, value),
        removeItem: (key: string) => void storageItems.delete(key),
        clear: () => storageItems.clear(),
      },
    },
    HTMLElement: class {},
    // The page then reads over HTTP, as it does while `/api/ws` is down.
    WebSocket: undefined,
    fetch: server.fetch,
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const cache = new QueryClient();
  const page = new FakeNode(document, "div");
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    // The module that holds a tab's machine is shared by every test file of a run.
    setTasksSource();
    cache.clear();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter initialEntries={[address]}>
          <Routes>
            <Route path="/tasks/:taskId?" element={<Tasks />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  await server.settle();

  const get = (what: string, matches: (node: FakeNode) => boolean) => {
    const [node] = page.findAll(matches);
    assert.ok(node, `the page has ${what}`);
    return node;
  };
  const button = (label: string) =>
    get(
      `a button ${label}`,
      (node) =>
        node.tagName === "button" &&
        (node.attributes["aria-label"] === label || node.textContent === label),
    );
  return {
    /** The ids of the listed tasks. */
    listed: () =>
      page
        .findAll((node) => node.attributes["data-slot"] === "task-row")
        .map((node) => node.attributes["data-task-id"]),
    /** Board cards indexed by task id. */
    card: (id: string) =>
      get(
        `a board card ${id}`,
        (node) =>
          node.attributes["data-slot"] === "task-card" && node.attributes["data-task-id"] === id,
      ),
    /** What the pane of the selected task says. */
    detail: () =>
      get("a pane", (node) => node.attributes["data-region"] === "task-detail").textContent,
    detailStatus: () =>
      get("a status pill", (node) => node.attributes["data-slot"] === "task-detail-status")
        .attributes["data-status"],
    findAll: (matches: (node: FakeNode) => boolean) => page.findAll(matches),
    storage: storageItems,
    async fireDocument(type: string, fields: Record<string, unknown> = {}) {
      const event = { type, preventDefault() {}, ...fields };
      await act(async () => {
        for (const entry of [...docListeners]) {
          if (entry.type === type) entry.listener(event);
        }
      });
      await server.settle();
    },
    text: () => page.textContent,
    /** Reads what the page shows again, as its polls do. */
    async refresh() {
      await act(async () => void cache.invalidateQueries());
      await server.settle();
    },
    offers: (label: string) => !("disabled" in button(label).attributes),
    async click(label: string) {
      await button(label).click();
      await server.settle();
    },
    /** Clicks the only link of the open form. */
    async clickReference(fields: Parameters<FakeNode["click"]>[0]) {
      const dialog = get("a dialog", (node) => node.tagName === "dialog");
      const [link] = dialog.findAll((node) => node.tagName === "a");
      await link.click(fields);
      await server.settle();
    },
    async select(id: string) {
      const row = get(`a row ${id}`, (node) => node.attributes["data-task-id"] === id);
      await act(async () => row.props.onClick({}));
      await server.settle();
    },
    /** Types a comment on the selected task and sends it with Enter. */
    async comment(text: string) {
      await button("Add note").click();
      const input = get(
        "a field for a comment",
        (node) => node.attributes["aria-label"] === "Add a plain note",
      );
      input.appendChild(document.createTextNode(text));
      const event = { currentTarget: input, nativeEvent: {}, preventDefault() {} };
      await act(async () => input.props.onInput(event));
      await act(async () => input.props.onKeyDown({ ...event, key: "Enter" }));
      await server.settle();
    },
    async search(text: string) {
      const input = get("a search", (node) => node.attributes["aria-label"] === "Search tasks");
      await act(async () => input.props.onChange({ target: { value: text } }));
      await server.settle();
    },
    async searchBlockers(text: string) {
      const input = get(
        "a blocker search",
        (node) => node.attributes["data-slot"] === "task-blocker-search",
      );
      await act(async () => input.props.onChange({ target: { value: text } }));
      await server.settle();
    },
    async pickBlockerCandidate(id: string) {
      const candidate = get(
        `a blocker candidate ${id}`,
        (node) =>
          node.attributes["data-slot"] === "task-blocker-candidate" &&
          node.attributes["data-task-id"] === id,
      );
      await candidate.click();
      await server.settle();
    },
    /** What the open form holds as the task's details. */
    details: () => get("a field for details", (node) => node.attributes.name === "details").value,
    async fill(name: string, value: string) {
      const field = get(`a field ${name}`, (node) => node.attributes.name === name);
      await act(async () => field.props.onChange({ target: { name, value } }));
    },
    /** Submits the open form. */
    async save() {
      const dialog = get("a dialog", (node) => node.tagName === "dialog");
      const [form] = dialog.findAll((node) => node.tagName === "form");
      await act(async () => form.props.onSubmit({ preventDefault() {} }));
      await server.settle();
    },
  };
}

const store = (): StoredTask[] => [
  { id: "T-1", title: "Rotate the relay key", details: "Ask the harbour office first" },
  { id: "T-2", title: "Write the release notes", details: "Mention the lighthouse" },
  {
    id: "T-3",
    title: "Count the containers",
    details: "Only the blue ones",
    status: "done",
    result: { counted: 417 },
  },
];

test("the page loads the text of the open task and of no other", async (context) => {
  const server = new FakeServer(store());
  const page = await openTasks(context, server, "/tasks/T-3");
  assert.match(page.detail(), /Only the blue ones/);
  assert.match(page.detail(), /Completed result.*"counted": 417/s);

  await page.select("T-1");
  assert.match(page.detail(), /Ask the harbour office first/);
  await page.click("More actions");
  await page.click("Mark done");
  assert.equal(server.asksFor("CompleteTask"), 1);

  const sent = server.answers.map((answer) => answer.body).join("\n");
  assert.match(sent, /Write the release notes/);
  assert.doesNotMatch(sent, /lighthouse/);
});

test("a search looks through the details too, which it reads once", async (context) => {
  const server = new FakeServer(store());
  const page = await openTasks(context, server);
  const answer = server.hold("TaskBodies");
  await page.search("harbour");
  assert.deepEqual(page.listed(), []);
  assert.match(page.text(), /Searching the task details…/);
  await answer();
  assert.deepEqual(page.listed(), ["T-1"]);

  await page.search("lighthouse");
  assert.deepEqual(page.listed(), ["T-2"]);
  await page.click("More actions");
  await page.click("Mark done");
  await page.search("");
  await page.search("nowhere");
  assert.match(page.text(), /No tasks match these filters/);
  assert.equal(server.asksFor("TaskBodies"), 1);
});

test("a search that cannot read the details says so and can try again", async (context) => {
  const server = new FakeServer(store());
  const page = await openTasks(context, server);
  const answer = server.hold("TaskBodies");
  await page.search("harbour");
  await answer("the store is locked");
  assert.match(page.text(), /Couldn’t load the task details to search: the store is locked/);
  await page.click("Try again");
  assert.deepEqual(page.listed(), ["T-1"]);
  assert.doesNotMatch(page.text(), /Couldn’t load/);
});

test("a search typed over one from a while ago reads the details again", async (context) => {
  const server = new FakeServer(store());
  const page = await openTasks(context, server);
  await page.search("harbour");
  server.change("T-2", { details: "Mention the pilot station" });
  const { now } = Date;
  context.after(() => {
    Date.now = now;
  });
  Date.now = () => now() + 120_000;

  const answer = server.hold("TaskBodies");
  await page.search("pil");
  await page.search("pilot");
  assert.match(page.text(), /Searching the task details…/);
  await answer();
  assert.deepEqual(page.listed(), ["T-2"]);
  assert.equal(server.asksFor("TaskBodies"), 2);
});

test("a task cannot be edited before its details are read", async (context) => {
  const server = new FakeServer(store());
  const answer = server.hold("TaskById");
  const page = await openTasks(context, server, "/tasks/T-1");
  assert.match(page.detail(), /Loading details…/);
  await page.click("More actions");
  assert.equal(page.offers("Edit task…"), false);

  await answer("the store is locked");
  assert.match(page.detail(), /Couldn’t load the task details: the store is locked/);
  assert.equal(page.offers("Edit task…"), false);

  await page.click("Try again");
  assert.equal(page.offers("Edit task…"), true);
  await page.click("Edit task…");
  assert.equal(page.details(), "Ask the harbour office first");
});

test("a task opened again is not edited from the details it had last time", async (context) => {
  const server = new FakeServer(store());
  const page = await openTasks(context, server, "/tasks/T-1");
  await page.select("T-2");
  server.change("T-1", { details: "Ask the pilot station" });
  // The list in the answer tells the page that T-1 has changed.
  await page.click("More actions");
  await page.click("Mark done");

  const answer = server.hold("TaskById");
  await page.select("T-1");
  await page.click("More actions");
  assert.equal(page.offers("Edit task…"), false);
  await answer();
  await page.click("Edit task…");
  assert.equal(page.details(), "Ask the pilot station");
});

test("a task can still be edited after a comment on it", async (context) => {
  const server = new FakeServer(store());
  const page = await openTasks(context, server, "/tasks/T-1");
  await page.comment("The office is closed until Monday");
  assert.equal(server.asksFor("AddTaskComment"), 1);
  await page.click("More actions");
  assert.equal(page.offers("Edit task…"), true);
});

test("saved details are shown and found at once", async (context) => {
  const server = new FakeServer(store());
  const page = await openTasks(context, server, "/tasks/T-1");
  await page.search("harbour");
  await page.click("More actions");
  await page.click("Edit task…");
  const answer = server.hold("TaskById");
  await page.fill("details", "Ask the pilot station");
  await page.save();
  assert.match(page.detail(), /Ask the pilot station/);
  assert.deepEqual(page.listed(), []);
  await answer();
  assert.match(page.detail(), /Ask the pilot station/);
});

test("an edit leaves alone what an agent changed while its form was open", async (context) => {
  const server = new FakeServer(store());
  const page = await openTasks(context, server, "/tasks/T-1");
  await page.click("More actions");
  await page.click("Edit task…");
  server.change("T-1", { details: "Ask the pilot station", assignee: "solver" });
  await page.refresh();
  assert.match(page.detail(), /Rotate the relay key.*solver.*Ask the pilot station/s);
  await page.fill("title", "Rotate both relay keys");
  await page.save();
  assert.match(page.detail(), /Rotate both relay keys.*solver.*Ask the pilot station/s);
});

for (const { how, click } of [
  { how: "a ⌘-click", click: { metaKey: true } },
  { how: "a middle click", click: { type: "auxclick", button: 1 } },
])
  test(`${how} on a reference to another machine keeps the page and its open form`, async (context) => {
    const page = await openTasks(context, new FakeServer(store()), "/tasks/T-1");
    await page.click("More actions");
    await page.click("Edit task…");
    const typed = "Ask the pilot station, see [[adi:task:T-9@studio]]";
    await page.fill("details", typed);
    await page.click("Preview");
    await page.clickReference(click);
    await page.click("Write");
    assert.equal(page.details(), typed);
  });

test("board cards show a working indicator when an agent is running on the task", async (context) => {
  const server = new FakeServer(
    [
      { id: "T-1", title: "Assigned and running", assignee: "adi-dev" },
      { id: "T-2", title: "Idle task", assignee: "adi-dev" },
      { id: "T-3", title: "Two agents running" },
    ],
    [
      { taskId: "T-1", count: 1, runningAgents: ["adi-dev"] },
      { taskId: "T-2", count: 2, runningAgents: [] },
      { taskId: "T-3", count: 2, runningAgents: ["adi-dev", "reviewer"] },
    ],
  );
  const page = await openTasks(context, server);
  await page.click("Board");

  const card1 = page.card("T-1");
  assert.equal(card1.attributes["data-running"], "true");
  const [badge1] = card1.findAll((n) => n.attributes["data-slot"] === "task-card-running");
  assert.ok(badge1);
  assert.equal(badge1.textContent, "Working");
  assert.equal(badge1.attributes["aria-label"], "adi-dev is working on this task");
  assert.equal(
    card1.findAll((n) => n.attributes["data-slot"] === "task-card-running-agent").length,
    0,
  );

  const card2 = page.card("T-2");
  assert.equal(card2.attributes["data-running"], undefined);
  assert.equal(card2.findAll((n) => n.attributes["data-slot"] === "task-card-running").length, 0);

  const card3 = page.card("T-3");
  assert.equal(card3.attributes["data-running"], "true");
  const [badge3] = card3.findAll((n) => n.attributes["data-slot"] === "task-card-running");
  assert.ok(badge3);
  assert.equal(badge3.textContent, "2 working");
  assert.equal(badge3.attributes["aria-label"], "adi-dev, reviewer are working on this task");
  const extraAgents3 = card3
    .findAll((n) => n.attributes["data-slot"] === "task-card-running-agent")
    .map((n) => n.textContent);
  assert.deepEqual(extraAgents3, ["adi-dev", "reviewer"]);
});

test("multi-machine tasks merge stores, disambiguate identical IDs, and route actions per machine", async (context) => {
  const localServer = new FakeServer([
    {
      id: "T-1",
      title: "Local task one",
      details: "Local harbour instructions",
      updatedAt: 1_700_000_200,
    },
  ]);
  const studioServer = new FakeServer([
    {
      id: "T-1",
      title: "Studio task one",
      details: "Studio lighthouse instructions",
      updatedAt: 1_700_000_100,
    },
    {
      id: "T-2",
      title: "Studio task two",
      details: "Second studio task",
      updatedAt: 1_700_000_050,
    },
  ]);

  const combinedServer = new FakeServer([]);
  let asked = 0;
  const multiFetch = async (url: string, init?: RequestInit) => {
    asked += 1;
    if (url.includes("/node/studio/")) return studioServer.fetch(url, init);
    return localServer.fetch(url, init);
  };
  const settleBoth = async () => {
    for (let quiet = 0, prev = asked; quiet < 4; quiet += 1) {
      await act(async () => new Promise((resolve) => setTimeout(resolve)));
      if (prev !== asked) quiet = 0;
      prev = asked;
    }
  };
  Object.defineProperty(combinedServer, "fetch", { value: multiFetch });
  Object.defineProperty(combinedServer, "settle", { value: settleBoth });

  setTasksSources({ local: true, nodes: ["studio"] });
  const page = await openTasks(context, combinedServer, "/tasks");

  // Both machines' T-1 rows are shown without colliding, along with studio's T-2.
  assert.deepEqual(page.listed(), ["T-1", "T-1", "T-2"]);
  assert.match(page.text(), /Local task one/);
  assert.match(page.text(), /Studio task one/);
  assert.match(page.text(), /This machine/);
  assert.match(page.text(), /studio/);

  // Searching details spans both machines.
  await page.search("lighthouse");
  assert.deepEqual(page.listed(), ["T-1"]);
  assert.match(page.detail(), /Studio lighthouse instructions/);

  // Completing the studio task sends the mutation to studio, never local.
  await page.click("More actions");
  await page.click("Mark done");
  assert.equal(studioServer.asksFor("CompleteTask"), 1);
  assert.equal(localServer.asksFor("CompleteTask"), 0);
});

test("multi-machine tasks stay usable when one selected machine is offline", async (context) => {
  const localServer = new FakeServer([
    { id: "T-1", title: "Local healthy task", details: "Still works" },
  ]);
  const combinedServer = new FakeServer([]);
  let asked = 0;
  const multiFetch = async (url: string, init?: RequestInit) => {
    asked += 1;
    if (url.includes("/node/studio/")) {
      return Response.json({ error: "studio is unreachable" }, { status: 502 });
    }
    return localServer.fetch(url, init);
  };
  const settleBoth = async () => {
    for (let quiet = 0, prev = asked; quiet < 4; quiet += 1) {
      await act(async () => new Promise((resolve) => setTimeout(resolve)));
      if (prev !== asked) quiet = 0;
      prev = asked;
    }
  };
  Object.defineProperty(combinedServer, "fetch", { value: multiFetch });
  Object.defineProperty(combinedServer, "settle", { value: settleBoth });

  setTasksSources({ local: true, nodes: ["studio"] });
  const page = await openTasks(context, combinedServer, "/tasks");

  assert.deepEqual(page.listed(), ["T-1"]);
  assert.match(page.text(), /Local healthy task/);
  assert.match(page.text(), /Couldn’t load tasks from studio/);
});

test("blocked_by dependencies can be added, navigated, removed, and surface cycle errors", async (context) => {
  const server = new FakeServer([
    { id: "T-1", title: "Foundation work", details: "Step one" },
    { id: "T-2", title: "Dependent work", details: "Step two", blockedBy: ["T-1"] },
    { id: "T-3", title: "Done prerequisite", details: "Already finished", status: "done" },
  ]);
  const page = await openTasks(context, server, "/tasks/T-2");

  // T-2 is blocked by T-1 (open), so detail pane shows Blocked status and T-1 in Blocked by.
  assert.equal(page.detailStatus(), "blocked");
  assert.match(page.detail(), /Blocked by.*1 open.*Foundation work.*Open.*T-1/s);

  // Switch to Board view to verify blocked column card shows the open blocker indicator.
  await page.click("Board");
  const blockedCard = page.card("T-2");
  const [blockerTag] = blockedCard.findAll(
    (node) => node.attributes["data-slot"] === "task-card-blocked-by",
  );
  assert.ok(blockerTag);
  assert.equal(blockerTag.textContent, "1 blocker");

  // Open T-2 again in detail, click blocker T-1 to navigate to it, and verify Blocks section.
  await page.select("T-2");
  const [blockerRow] = page.findAll(
    (node) =>
      node.attributes["data-slot"] === "task-detail-blocker" &&
      node.attributes["data-blocker-id"] === "T-1",
  );
  assert.ok(blockerRow);
  const [blockerLink] = blockerRow.findAll((node) => node.tagName === "button");
  await blockerLink.click();
  await server.settle();
  assert.match(page.detail(), /Foundation work/);
  assert.match(page.detail(), /Blocks.*1.*Dependent work.*Blocked.*T-2/s);

  // Attempting to make T-1 blocked by T-2 creates a cycle and surfaces the server error cleanly.
  await page.click("Add blocker");
  // Self (T-1) is excluded from candidates.
  const candidateIds = page
    .findAll((node) => node.attributes["data-slot"] === "task-blocker-candidate")
    .map((node) => node.attributes["data-task-id"]);
  assert.equal(candidateIds.includes("T-1"), false);
  assert.equal(candidateIds.includes("T-2"), true);
  await page.searchBlockers("Dependent");
  await page.pickBlockerCandidate("T-2");
  assert.equal(server.asksFor("AddTaskBlocker"), 1);
  const [blockerError] = page.findAll(
    (node) => node.attributes["data-slot"] === "task-blocker-error",
  );
  assert.ok(blockerError);
  assert.match(blockerError.textContent, /dependency cycle/);

  // Navigate to T-2 via the Blocks link and remove T-1 as a blocker -> T-2 becomes open again.
  const [blocksItem] = page.findAll(
    (node) =>
      node.attributes["data-slot"] === "task-detail-blocks-item" &&
      node.attributes["data-blocked-id"] === "T-2",
  );
  await blocksItem.click();
  await server.settle();
  assert.equal(page.detailStatus(), "blocked");

  // Add T-3 (done) as a blocker: excluded after adding, doesn't block by itself once T-1 is removed.
  await page.click("Add blocker");
  await page.searchBlockers("T-3");
  await page.pickBlockerCandidate("T-3");
  assert.equal(server.asksFor("AddTaskBlocker"), 2);
  assert.match(page.detail(), /Done prerequisite.*Done.*T-3/s);

  // Remove open blocker T-1 -> T-2 transitions from blocked to open while T-3 stays resolved.
  await page.click("Remove blocker T-1");
  assert.equal(server.asksFor("RemoveTaskBlocker"), 1);
  assert.equal(page.detailStatus(), "open");
  assert.match(page.detail(), /Blocked by.*1 resolved.*Done prerequisite.*Done.*T-3/s);
});

test("Gantt view widens filters, renders hierarchy & arrows, supports bar drag, dependency linking/unlinking, and schedule edits", async (context) => {
  const day0 = startOfLocalDaySec(Math.floor(Date.now() / 1000));
  const day3 = day0 + 3 * DAY_SECONDS;
  const server = new FakeServer([
    {
      id: "EPIC-1",
      title: "Release milestone",
      details: "Parent epic",
    },
    {
      id: "T-1",
      title: "Build API",
      parent: "EPIC-1",
      startAt: day0,
      dueAt: day3,
    },
    {
      id: "T-2",
      title: "Wire Gantt UI",
      parent: "EPIC-1",
      blockedBy: ["T-1"],
    },
    {
      id: "T-3",
      title: "QA verification",
    },
  ]);

  const page = await openTasks(context, server, "/tasks");

  // Default List view hides blocked tasks (EPIC-1 is blocked by open children).
  assert.deepEqual(page.listed(), ["T-3"]);

  // Switch to Gantt -> widens default status filter so blocked tasks + hierarchy + dependency edges appear immediately.
  await page.click("Gantt");
  assert.equal(page.storage.get("adi:tasks:view-mode"), "gantt");

  const treeIds = () =>
    page
      .findAll((node) => node.attributes["data-slot"] === "gantt-tree-row")
      .map((node) => node.attributes["data-task-id"]);
  assert.deepEqual(treeIds(), ["EPIC-1", "T-1", "T-2", "T-3"]);

  // Collapse EPIC-1 hides its subtasks T-1 and T-2; expanding restores them.
  await page.click("Collapse EPIC-1");
  assert.deepEqual(treeIds(), ["EPIC-1", "T-3"]);
  await page.click("Expand EPIC-1");
  assert.deepEqual(treeIds(), ["EPIC-1", "T-1", "T-2", "T-3"]);

  // Existing dependency arrow T-1 -> T-2 is rendered.
  const edgeIds = () =>
    page
      .findAll((node) => node.attributes["data-slot"] === "gantt-dependency-edge")
      .map(
        (node) => `${node.attributes["data-blocker-id"]}->${node.attributes["data-dependent-id"]}`,
      );
  assert.deepEqual(edgeIds(), ["T-1->T-2"]);

  // Zoom switching works and persists.
  await page.click("Day");
  assert.equal(page.storage.get("adi:tasks:gantt-zoom"), "day");
  await page.click("Week");
  assert.equal(page.storage.get("adi:tasks:gantt-zoom"), "week");

  // Drag T-1 bar right by +48px on Week zoom (24px/day -> +2 days) calls UpdateTask with shifted startAt & dueAt.
  const [bar1] = page.findAll(
    (node) =>
      node.attributes["data-slot"] === "gantt-bar" && node.attributes["data-task-id"] === "T-1",
  );
  assert.ok(bar1);
  assert.equal(bar1.attributes["data-planned"], "true");
  await act(async () =>
    bar1.props.onPointerDown({
      button: 0,
      clientX: 100,
      preventDefault() {},
      stopPropagation() {},
    }),
  );
  await page.fireDocument("pointermove", { clientX: 148 });
  await page.fireDocument("pointerup", { clientX: 148 });
  assert.equal(server.asksFor("UpdateTask"), 1);

  const lastUpdate = JSON.parse(
    server.answers.filter((a) => a.operation === "UpdateTask").at(-1)!.body,
  ).data.updateTask as ServerTaskRow[];
  const updatedT1 = lastUpdate.find((t) => t.id === "T-1")!;
  assert.equal(updatedT1.startAt, day0 + 2 * DAY_SECONDS);
  assert.equal(updatedT1.dueAt, day3 + 2 * DAY_SECONDS);

  // Drag connector handle from T-2 onto T-3 calls AddTaskBlocker(id="T-3", blockerId="T-2").
  const [connectT2] = page.findAll(
    (node) =>
      node.attributes["data-slot"] === "gantt-connect-handle" &&
      node.attributes["data-task-id"] === "T-2",
  );
  const [barT3] = page.findAll(
    (node) =>
      node.attributes["data-slot"] === "gantt-bar" && node.attributes["data-task-id"] === "T-3",
  );
  assert.ok(connectT2 && barT3);
  await act(async () =>
    connectT2.props.onPointerDown({
      button: 0,
      clientX: 200,
      preventDefault() {},
      stopPropagation() {},
    }),
  );
  await act(async () =>
    barT3.props.onPointerUp({
      button: 0,
      stopPropagation() {},
    }),
  );
  await server.settle();
  assert.equal(server.asksFor("AddTaskBlocker"), 1);
  assert.deepEqual(edgeIds().sort(), ["T-1->T-2", "T-2->T-3"]);

  // Attempting to drag a cycle (T-3 -> T-1) surfaces the cycle error inline in Gantt.
  const [connectT3] = page.findAll(
    (node) =>
      node.attributes["data-slot"] === "gantt-connect-handle" &&
      node.attributes["data-task-id"] === "T-3",
  );
  const [barT1Again] = page.findAll(
    (node) =>
      node.attributes["data-slot"] === "gantt-bar" && node.attributes["data-task-id"] === "T-1",
  );
  await act(async () =>
    connectT3.props.onPointerDown({
      button: 0,
      clientX: 300,
      preventDefault() {},
      stopPropagation() {},
    }),
  );
  await act(async () =>
    barT1Again.props.onPointerUp({
      button: 0,
      stopPropagation() {},
    }),
  );
  await server.settle();
  const [ganttErr] = page.findAll((node) => node.attributes["data-slot"] === "gantt-error");
  assert.ok(ganttErr);
  assert.match(ganttErr.textContent, /dependency cycle/);

  // Clicking the T-2 -> T-3 arrow opens the remove popover, and Remove calls RemoveTaskBlocker.
  const [edge23] = page.findAll(
    (node) =>
      node.attributes["data-slot"] === "gantt-dependency-edge" &&
      node.attributes["data-blocker-id"] === "T-2" &&
      node.attributes["data-dependent-id"] === "T-3",
  );
  assert.ok(edge23);
  await act(async () => edge23.props.onClick({ stopPropagation() {} }));
  await server.settle();
  const [popover] = page.findAll((node) => node.attributes["data-slot"] === "gantt-edge-popover");
  assert.ok(popover);
  await page.click("Remove dependency T-2 to T-3");
  assert.equal(server.asksFor("RemoveTaskBlocker"), 1);
  assert.deepEqual(edgeIds(), ["T-1->T-2"]);

  // Selecting T-1 in the tree opens the detail pane where schedule dates can be cleared and Escape closes it.
  const [selectT1] = page.findAll(
    (node) =>
      node.attributes["data-slot"] === "gantt-tree-select" &&
      node.attributes["data-task-id"] === "T-1",
  );
  assert.ok(selectT1);
  await selectT1.click();
  await server.settle();
  assert.match(page.detail(), /Build API/);

  // Clear start date in detail pane -> sends startAt: null.
  await page.click("Clear detail start date");
  assert.equal(server.asksFor("UpdateTask"), 2);
  const afterClear = JSON.parse(
    server.answers.filter((a) => a.operation === "UpdateTask").at(-1)!.body,
  ).data.updateTask as ServerTaskRow[];
  assert.equal(afterClear.find((t) => t.id === "T-1")!.startAt, null);
  assert.equal(afterClear.find((t) => t.id === "T-1")!.dueAt, day3 + 2 * DAY_SECONDS);

  // Set start date via detail input -> sends Unix seconds.
  const [startInput] = page.findAll(
    (node) => node.attributes["data-slot"] === "task-detail-start-at",
  );
  assert.ok(startInput);
  await act(async () => startInput.props.onChange({ target: { value: "2026-12-01" } }));
  await server.settle();
  const afterSet = JSON.parse(
    server.answers.filter((a) => a.operation === "UpdateTask").at(-1)!.body,
  ).data.updateTask as ServerTaskRow[];
  assert.equal(afterSet.find((t) => t.id === "T-1")!.startAt, dateInputToUnixSec("2026-12-01"));

  // Escape closes the detail overlay in Gantt mode.
  await page.fireDocument("keydown", { key: "Escape" });
  assert.equal(page.findAll((node) => node.attributes["data-region"] === "task-detail").length, 0);
});

test("default age filter hides old done (>30d) and archived (>7d) tasks across List, Board, and Gantt without showing Clear", async (context) => {
  const nowSec = Math.floor(Date.now() / 1000);
  const server = new FakeServer([
    {
      id: "OPEN-OLD",
      title: "Old open epic",
      details: "Still active",
      createdAt: nowSec - 120 * DAY_SECONDS,
      updatedAt: nowSec - 120 * DAY_SECONDS,
    },
    {
      id: "SUB-DONE-OLD",
      title: "Old done subtask",
      parent: "OPEN-OLD",
      status: "done",
      updatedAt: nowSec - 45 * DAY_SECONDS,
    },
    {
      id: "DONE-RECENT",
      title: "Recently completed task",
      status: "done",
      updatedAt: nowSec - 5 * DAY_SECONDS,
    },
    {
      id: "DONE-OLD",
      title: "Ancient completed task",
      details: "Direct link must still open",
      status: "done",
      updatedAt: nowSec - 60 * DAY_SECONDS,
    },
    {
      id: "ARCH-RECENT",
      title: "Recently archived task",
      status: "archived",
      updatedAt: nowSec - 2 * DAY_SECONDS,
    },
    {
      id: "ARCH-OLD",
      title: "Ancient archived task",
      status: "archived",
      updatedAt: nowSec - 15 * DAY_SECONDS,
    },
  ]);

  // Direct link to an old done task still loads and displays its detail pane
  const page = await openTasks(context, server, "/tasks/DONE-OLD");
  assert.match(page.detail(), /Ancient completed task/);
  assert.match(page.detail(), /Direct link must still open/);

  // Default List view shows Open tasks only and does NOT show Clear
  assert.deepEqual(page.listed(), ["OPEN-OLD"]);
  assert.equal(
    page.findAll((node) => node.attributes["data-slot"] === "tasks-clear-filters").length,
    0,
  );

  // Switch to Board view: shows open + recent done + recent archived, hides DONE-OLD & ARCH-OLD, no Clear button
  await page.click("Board");
  const boardCardIds = () =>
    page
      .findAll((node) => node.attributes["data-slot"] === "task-card")
      .map((node) => node.attributes["data-task-id"])
      .sort();
  assert.deepEqual(boardCardIds(), ["ARCH-RECENT", "DONE-RECENT", "OPEN-OLD"]);
  assert.equal(
    page.findAll((node) => node.attributes["data-slot"] === "tasks-clear-filters").length,
    0,
  );

  // Toolbar shows quiet one-click toggle with exact hidden count (DONE-OLD + ARCH-OLD = 2)
  const [toggleBtn] = page.findAll(
    (node) => node.attributes["data-slot"] === "tasks-older-closed-toggle",
  );
  assert.ok(toggleBtn);
  assert.match(toggleBtn.textContent, /2 older hidden/);

  // Switch to Gantt view: hides DONE-OLD, ARCH-OLD, and nested SUB-DONE-OLD; Clear still hidden
  await page.click("Gantt");
  const ganttRowIds = () =>
    page
      .findAll((node) => node.attributes["data-slot"] === "gantt-tree-row")
      .map((node) => node.attributes["data-task-id"])
      .sort();
  assert.deepEqual(ganttRowIds(), ["ARCH-RECENT", "DONE-RECENT", "OPEN-OLD"]);
  assert.equal(
    page.findAll((node) => node.attributes["data-slot"] === "tasks-clear-filters").length,
    0,
  );

  // Click the toggle to reveal older done & archived tasks (including nested SUB-DONE-OLD) -> Clear appears
  const [ganttToggle] = page.findAll(
    (node) => node.attributes["data-slot"] === "tasks-older-closed-toggle",
  );
  await ganttToggle.click();
  await server.settle();
  assert.deepEqual(ganttRowIds(), [
    "ARCH-OLD",
    "ARCH-RECENT",
    "DONE-OLD",
    "DONE-RECENT",
    "OPEN-OLD",
    "SUB-DONE-OLD",
  ]);
  const [clearBtn] = page.findAll((node) => node.attributes["data-slot"] === "tasks-clear-filters");
  assert.ok(clearBtn);

  // Clicking Clear resets back to default age hiding
  await clearBtn.click();
  await server.settle();
  assert.deepEqual(ganttRowIds(), ["ARCH-RECENT", "DONE-RECENT", "OPEN-OLD"]);
  assert.equal(
    page.findAll((node) => node.attributes["data-slot"] === "tasks-clear-filters").length,
    0,
  );
});
