/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { readFilesSource, setFilesSource } from "../../lib/files-source";
import { readKnowledgeSources, setKnowledgeSource } from "../../lib/knowledge-source";
import { createMachineChoice } from "../../lib/machine-choice";
import { createMachineSources } from "../../lib/machine-sources";
import { sourceKey } from "../../lib/app-chat-sources";
import { dateInputToUnixSec, type TaskRow, type WholeTaskRow } from "../../lib/tasks";
import { readTasksSource, readTasksSources, setTasksSource } from "../../lib/tasks-source";
import { TasksDialogs, type TaskFormDialogState } from "./TasksDialogs";

const task: WholeTaskRow = {
  id: "T-1",
  title: "Fix teh typo",
  details: "First notes",
  assignee: "ihor, solver",
  tag: "docs",
  cwd: "~/repo",
  parent: "T-9",
  blocked_by: [],
  blocks: [],
  blocked_by_open: 0,
  status: "open",
  effective: "ready",
  children_total: 0,
  children_open: 0,
  created_at: 1_700_000_000,
  updated_at: 1_700_000_000,
};

/** As much of a DOM node as React draws the dialog with and a test fills in. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  value = "";
  // Attributes are kept as properties, which is where React puts some of them itself.
  name?: string;
  role?: string;
  href?: string;
  target?: string;
  "aria-label"?: string;
  "data-slot"?: string;
  "data-task-id"?: string;
  parentNode?: FakeNode;
  children: FakeNode[] = [];
  listeners: { type: string; listener: (event: object) => void }[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  addEventListener(type: string, listener: (event: object) => void) {
    this.listeners.push({ type, listener });
  }
  setAttribute(name: string, value: string) {
    Object.assign(this, { [name]: value });
  }
  removeAttribute() {}
  focus() {}
  showModal() {}
  close() {}
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = undefined;
  }
  get textContent(): string {
    return this.nodeValue + this.children.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.children = [];
    this.nodeValue = text;
  }
  find(matches: (node: FakeNode) => boolean): FakeNode | undefined {
    for (const child of this.children) {
      const found = matches(child) ? child : child.find(matches);
      if (found) return found;
    }
    return undefined;
  }
  findAll(matches: (node: FakeNode) => boolean): FakeNode[] {
    return this.children.flatMap((child) => [
      ...(matches(child) ? [child] : []),
      ...child.findAll(matches),
    ]);
  }
  get props(): Record<string, (event: object) => void> {
    return Object.entries(this).find(([key]) => key.startsWith("__reactProps$"))![1];
  }
  async fire(type: string, fields = {}) {
    const event = { type, target: this, button: 0, preventDefault() {}, ...fields };
    await act(async () => {
      for (let node: FakeNode | undefined = this; node; node = node.parentNode)
        for (const on of node.listeners) if (on.type === type) on.listener(event);
    });
  }
}

const storage = (items = new Map<string, string>()) => ({
  getItem: (key: string) => items.get(key) ?? null,
  setItem: (key: string, value: string) => void items.set(key, value),
  clear: () => items.clear(),
});

/**
 * Opens a dialog of the Tasks page of `source`, whose list no longer has the task, on a server with
 * one answer.
 */
async function openDialog(
  context: TestContext,
  opened: TaskFormDialogState,
  {
    refusal = null,
    source,
    busy = false,
    allTasks = [],
  }: { refusal?: string | null; source?: string; busy?: boolean; allTasks?: TaskRow[] } = {},
) {
  const document = {
    nodeType: 9,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
  };
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      localStorage: storage(),
      sessionStorage: storage(),
      clearTimeout() {},
    },
    HTMLElement: class {},
    // The assignee field never hears which agents and users there are.
    fetch: () => new Promise(() => {}),
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const page = new FakeNode(document, "div");
  /** What the page asked the server for, in order, without the fields that JSON leaves out. */
  const sent: { create?: object; update?: object }[] = [];
  function Page() {
    const [formDialog, setFormDialog] = useState<TaskFormDialogState>(() =>
      opened && opened.mode === "create" ? { ...opened, source } : opened,
    );
    const [error, setError] = useState<string | null>(null);
    const answer = (request: (typeof sent)[number]) => {
      sent.push(JSON.parse(JSON.stringify(request)));
      setError(refusal);
      return Promise.resolve(refusal === null);
    };
    return (
      <TasksDialogs
        availableSources={[source]}
        formDialog={formDialog}
        givingUpTask={undefined}
        deletingTask={undefined}
        projectOptionsBySource={new Map()}
        rawTasksBySource={new Map([[sourceKey(source), allTasks]])}
        busy={busy}
        error={error}
        onClearError={() => setError(null)}
        onChangeFormSource={(nextSource) =>
          setFormDialog((cur) => (cur?.mode === "create" ? { ...cur, source: nextSource } : cur))
        }
        onCloseForm={() => setFormDialog(null)}
        onCreate={(_targetSource, create) => answer({ create })}
        onUpdate={(_targetSource, update) => answer({ update })}
        onGiveUp={async () => false}
        onCloseGiveUp={() => {}}
        onConfirmDelete={async () => {}}
        onCloseDelete={() => {}}
      />
    );
  }
  const root = createRoot(page as unknown as Element);
  setTasksSource(source);
  context.after(async () => {
    await act(async () => root.unmount());
    // The modules that hold a tab's machines are shared by every test file of a run.
    for (const forget of [setFilesSource, setKnowledgeSource, setTasksSource]) forget();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Page />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );

  const get = (what: string, matches: (node: FakeNode) => boolean) => {
    const node = page.find(matches);
    assert.ok(node, `the dialog has ${what}`);
    return node;
  };
  const field = (name: string) => get(`a field ${name}`, (node) => node.name === name);
  return {
    sent,
    isOpen: () => Boolean(page.find((node) => node.tagName === "dialog")),
    error: () => page.find((node) => node.role === "alert")?.textContent,
    value: (name: string) => field(name).value,
    /** The form also takes a field's value when it is left, which React hears without a real DOM. */
    async fill(name: string, value: string) {
      field(name).value = value;
      await field(name).fire("focusout");
    },
    click: (label: string) =>
      get(
        `a button ${label}`,
        (node) =>
          node["aria-label"] === label || (node.tagName === "button" && node.textContent === label),
      ).fire("click"),
    /** Presses the mouse on a field, or else on the backdrop, and lets go over the backdrop. */
    async releaseOutside(pressedField?: string) {
      const form = get("a form in it", (node) => node.tagName === "dialog");
      await (pressedField ? field(pressedField) : form).fire("pointerdown");
      // A click is on the innermost element around both ends, and the backdrop is the dialog itself.
      await form.fire("click");
    },
    link: () => get("a link", (node) => node.tagName === "a"),
    findAll: (matches: (node: FakeNode) => boolean) => page.findAll(matches),
    async openBlockerMenu() {
      const input = get("a blocker input", (node) => node["data-slot"] === "task-blocker-input");
      await act(async () => input.props.onFocus({}));
    },
    async pickBlocker(id: string) {
      const opt = get(
        `a blocker option ${id}`,
        (node) => node["data-slot"] === "task-blocker-option" && node["data-task-id"] === id,
      );
      await opt.fire("click");
    },
    save: () => get("a form", (node) => node.tagName === "form").fire("submit"),
  };
}

test("an edit sends what was changed in the form and leaves the rest to others", async (context) => {
  const dialog = await openDialog(context, { mode: "edit", task });
  await dialog.fill("title", "Fix the typo");
  await dialog.fill("details", "First notes");
  await dialog.fill("tag", "");
  await dialog.click("Remove ihor");
  await dialog.save();
  assert.deepEqual(dialog.sent, [
    { update: { id: "T-1", title: "Fix the typo", assignee: "solver", tag: "" } },
  ]);
  assert.equal(dialog.isOpen(), false);
});

test("an edit that changes nothing closes the form without a request", async (context) => {
  const dialog = await openDialog(context, { mode: "edit", task });
  await dialog.save();
  assert.deepEqual(dialog.sent, []);
  assert.equal(dialog.isOpen(), false);
});

test("a task deleted while it is edited is not created again, and the text stays", async (context) => {
  const refusal = 'no task with id "T-1"';
  const dialog = await openDialog(context, { mode: "edit", task }, { refusal });
  await dialog.fill("details", "Second notes");
  await dialog.save();
  assert.deepEqual(dialog.sent, [{ update: { id: "T-1", details: "Second notes" } }]);
  assert.equal(dialog.error(), refusal);
  assert.equal(dialog.value("details"), "Second notes");
});

test("a new task is created from what the form holds", async (context) => {
  const dialog = await openDialog(context, { mode: "create", defaultParent: "T-9" });
  await dialog.fill("title", "Write the notes");
  await dialog.save();
  assert.deepEqual(dialog.sent, [{ create: { title: "Write the notes", parent: "T-9" } }]);
  assert.equal(dialog.isOpen(), false);
});

test("create and edit forms allow selecting and clearing blocked_by tasks while excluding self", async (context) => {
  const candidates: TaskRow[] = [
    task,
    {
      ...task,
      id: "T-2",
      title: "Build schema",
      blocked_by: [],
      blocks: [],
      blocked_by_open: 0,
    },
    {
      ...task,
      id: "T-3",
      title: "Deploy API",
      blocked_by: [],
      blocks: [],
      blocked_by_open: 0,
    },
  ];

  // Create mode with blocker picked
  const createDialog = await openDialog(context, { mode: "create" }, { allTasks: candidates });
  await createDialog.fill("title", "Wire UI");
  await createDialog.openBlockerMenu();
  await createDialog.pickBlocker("T-2");
  await createDialog.save();
  assert.deepEqual(createDialog.sent, [{ create: { title: "Wire UI", blocked_by: ["T-2"] } }]);

  // Edit mode excludes self from options and sends [] when all blockers are removed
  const editDialog = await openDialog(
    context,
    { mode: "edit", task: { ...task, blocked_by: ["T-2"] } },
    { allTasks: candidates },
  );
  await editDialog.openBlockerMenu();
  const optionIds = editDialog
    .findAll((node) => node["data-slot"] === "task-blocker-option")
    .map((node) => node["data-task-id"]);
  assert.equal(optionIds.includes("T-1"), false);
  assert.equal(optionIds.includes("T-2"), true);
  assert.equal(optionIds.includes("T-3"), true);

  await editDialog.click("Remove blocker T-2");
  await editDialog.save();
  assert.deepEqual(editDialog.sent, [{ update: { id: "T-1", blocked_by: [] } }]);
});

test("create and edit forms handle start_at and due_at dates, validation, and explicit null clears", async (context) => {
  const startSec = dateInputToUnixSec("2026-12-10")!;
  const dueSec = dateInputToUnixSec("2026-12-14")!;

  // Create mode: reject due_at < start_at, then accept valid range
  const createDialog = await openDialog(context, { mode: "create" });
  await createDialog.fill("title", "Scheduled task");
  await createDialog.fill("start_at", "2026-12-14");
  await createDialog.fill("due_at", "2026-12-10");
  await createDialog.save();
  assert.deepEqual(createDialog.sent, []);
  assert.match(createDialog.error() ?? "", /Due date cannot be before start date/);
  assert.equal(createDialog.isOpen(), true);

  await createDialog.fill("start_at", "2026-12-10");
  await createDialog.fill("due_at", "2026-12-14");
  await createDialog.save();
  assert.deepEqual(createDialog.sent, [
    { create: { title: "Scheduled task", start_at: startSec, due_at: dueSec } },
  ]);
  assert.equal(createDialog.isOpen(), false);

  // Edit mode: clearing start_at sends explicit null while leaving due_at untouched
  const editDialog = await openDialog(context, {
    mode: "edit",
    task: { ...task, start_at: startSec, due_at: dueSec },
  });
  await editDialog.click("Clear start date");
  await editDialog.save();
  assert.deepEqual(editDialog.sent, [{ update: { id: "T-1", start_at: null } }]);
  assert.equal(editDialog.isOpen(), false);
});

test("text can be selected past the edge of the form, and only a click outside closes it", async (context) => {
  const dialog = await openDialog(context, { mode: "create" });
  await dialog.fill("details", "First notes");
  await dialog.releaseOutside("details");
  assert.equal(dialog.isOpen(), true);
  assert.equal(dialog.value("details"), "First notes");
  await dialog.releaseOutside();
  assert.equal(dialog.isOpen(), false);
});

test("a click outside does not close a form that is being saved", async (context) => {
  const dialog = await openDialog(context, { mode: "edit", task }, { busy: true });
  await dialog.releaseOutside();
  assert.equal(dialog.isOpen(), true);
});

for (const { source, href } of [
  { source: "studio", href: "/tasks/T-9?node=studio" },
  { source: undefined, href: "/tasks/T-9" },
])
  test(`a reference in the preview stays on the page's machine: ${source ?? "this one"}`, async (context) => {
    const dialog = await openDialog(context, { mode: "create" }, { source });
    await dialog.fill("details", "After [[adi:task:T-9]]");
    await dialog.click("Preview");
    assert.equal(dialog.link().href, href);
    // The page starts over, without the form, when the machine of its tasks changes.
    await dialog.link().fire("click");
    assert.equal(readTasksSource(), source);
  });

/** The machine on which a single-machine page starts in a new tab at `address`. */
function startOfNewTabChoice(storageKey: string, address?: string) {
  const { window } = globalThis;
  const { localStorage } = window;
  const newWindow = { localStorage, sessionStorage: storage(), location: { href: address } };
  Object.assign(globalThis, { window: newWindow });
  try {
    return createMachineChoice(storageKey).read();
  } finally {
    Object.assign(globalThis, { window });
  }
}

/** The machines on which a multi-machine page starts in a new tab at `address`. */
function startOfNewTabSources(storageKey: string, address?: string) {
  const { window } = globalThis;
  const { localStorage } = window;
  const newWindow = { localStorage, sessionStorage: storage(), location: { href: address } };
  Object.assign(globalThis, { window: newWindow });
  try {
    return createMachineSources(storageKey).read();
  } finally {
    Object.assign(globalThis, { window });
  }
}

for (const { text, page } of [
  { text: "After [[adi:task:T-9]]", page: "tasks" },
  { text: "![[adi:task:T-9]]", page: "tasks" },
  { text: "After [[adi:knowledge:team/rules]]", page: "knowledge" },
  { text: "After [[adi:file:agents/coder.toml]]", page: "files" },
  { text: "After `agents/coder.toml`", page: "files" },
  { text: "After [the agent](/files?path=agents/coder.toml)", page: "files" },
] as const)
  test(`a reference opened in another tab names its machine only there: ${text}`, async (context) => {
    const dialog = await openDialog(context, { mode: "create" });
    await dialog.fill("details", text);
    await dialog.click("Preview");
    const link = dialog.link();
    // Files opens every file in a tab of its own.
    assert.equal(link.target, page === "files" ? "_blank" : undefined);
    for (const { type, ...fields } of [
      ...(page === "files" ? [{ type: "click" }] : []),
      { type: "click", metaKey: true },
      { type: "auxclick", button: 1 },
    ]) {
      window.localStorage.clear();
      if (page === "files") {
        // This machine's text, in a tab that has been on the same page of another machine.
        setFilesSource("studio");
        await link.fire(type, fields);
        assert.equal(readFilesSource(), "studio");
        assert.equal(startOfNewTabChoice("adi-files-source", link.href), undefined);
        assert.equal(startOfNewTabChoice("adi-files-source"), "studio");
      } else if (page === "tasks") {
        setTasksSource("studio");
        await link.fire(type, fields);
        assert.deepEqual(readTasksSources(), { local: false, nodes: ["studio"] });
        assert.deepEqual(startOfNewTabSources("adi-tasks-sources", link.href), {
          local: true,
          nodes: ["studio"],
        });
        assert.deepEqual(startOfNewTabSources("adi-tasks-sources"), {
          local: false,
          nodes: ["studio"],
        });
      } else {
        setKnowledgeSource("studio");
        await link.fire(type, fields);
        assert.deepEqual(readKnowledgeSources(), { local: false, nodes: ["studio"] });
        assert.deepEqual(startOfNewTabSources("adi-knowledge-sources", link.href), {
          local: true,
          nodes: ["studio"],
        });
        assert.deepEqual(startOfNewTabSources("adi-knowledge-sources"), {
          local: false,
          nodes: ["studio"],
        });
      }
    }
  });
