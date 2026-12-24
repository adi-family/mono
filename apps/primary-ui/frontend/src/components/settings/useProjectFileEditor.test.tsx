/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { appApiBase } from "../../lib/app-api";
import { ToolsSettings } from "./ToolsSettings";

/*
 * ProjectsSettings.test.tsx takes the editor through what can happen to a file. These tests are
 * about what the tools page makes of it.
 */

/** As much of a DOM node as React draws the page with and a test reads, clicks and types in. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  options = [];
  value = "";
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  /** How React gives a new text area its text. */
  set defaultValue(text: string) {
    this.value = text;
  }
  addEventListener() {}
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  scrollIntoView() {}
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
  get textContent(): string {
    return this.nodeValue + this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    this.nodeValue = text;
  }
  find(matches: (node: FakeNode) => boolean): FakeNode | undefined {
    for (const child of this.childNodes) {
      const found = matches(child) ? child : child.find(matches);
      if (found) return found;
    }
  }
  slot(name: string) {
    return this.find((node) => node.attributes["data-slot"] === name);
  }
  /** React hears of events only from a real DOM, so this calls what it drew the node with. */
  send(handler: "onChange" | "onClick", event: object) {
    const [, props] = Object.entries(this).find(([key]) => key.startsWith("__reactProps$"))!;
    assert.ok(!props.disabled, `${this.textContent} is not disabled`);
    props[handler]({ preventDefault() {}, ...event });
  }
  click(label: string) {
    const target = this.find((node) => node.tagName === "button" && node.textContent === label);
    assert.ok(target, `there is a button called ${label}`);
    target.send("onClick", {});
  }
}

let machines = 0;

/** Opens the tools page of a machine with the tools `one` and `two`. Each script holds its name. */
async function openTools(context: TestContext) {
  // Ids of its own, so that a save this test leaves unanswered holds up no other test.
  const machineId = (machines += 1);
  const idOf = (name: string) => `${name}-${machineId}`;
  let tools = ["one", "two"].map((name) => ({
    id: idOf(name),
    name,
    runtime: "sh",
    linked: false,
    bin_name: name,
    system: false,
    created_at: 1,
    archived_at: null as number | null,
  }));
  const disk = new Map(tools.map(({ id, name }) => [id, name]));
  const held = new Map<string, Promise<string | undefined>>();
  const list = () => ({ tools, bin_dir: "/bin" });
  const script = (id: string) => ({
    id,
    path: `/store/${id}.sh`,
    content: disk.get(id),
    runtime: "sh",
  });
  const answers: Record<string, (sent: { id: string; content: string }) => object> = {
    "/projects": () => ({ projects: [] }),
    "/tools": list,
    "/tools/archive"({ id }) {
      tools = tools.map((tool) => (tool.id === id ? { ...tool, archived_at: 2 } : tool));
      return list();
    },
    "/tools/remove"({ id }) {
      tools = tools.filter((tool) => tool.id !== id);
      return list();
    },
    "/tools/script/read": ({ id }) => script(id),
    "/tools/script/write"({ id, content }) {
      disk.set(id, content);
      return script(id);
    },
  };

  const document = {
    nodeType: 9,
    body: undefined as FakeNode | undefined,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
  };
  const body = (document.body = new FakeNode(document, "body"));
  /** How many requests the page still waits for, apart from those that are held back. */
  let unanswered = 0;
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    // A notice would hide itself after a while. Here it stays for the test to read.
    window: { HTMLIFrameElement: class {}, setTimeout() {}, clearTimeout() {} },
    HTMLElement: FakeNode,
    async fetch(url: string, init?: RequestInit) {
      const request = url.slice(appApiBase().length);
      const sent = JSON.parse(String(init?.body ?? "{}"));
      const gate = held.get(`${request} ${sent.id}`);
      held.delete(`${request} ${sent.id}`);
      const found = request.endsWith("/write") ? undefined : answers[request](sent);
      if (!gate) unanswered += 1;
      const error = await gate;
      return {
        ok: !error,
        async json() {
          if (!gate) unanswered -= 1;
          return error ? { error } : (found ?? answers[request](sent));
        },
      };
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  const container = new FakeNode(document, "div");
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const cache = new QueryClient();
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  /** Does something and waits until the page has drawn every answer that is not held back. */
  async function step(action: () => unknown) {
    await act(async () => void action());
    // An answer can lead to another request, and React Query passes it on a turn later.
    for (let quiet = 0; quiet < 3; quiet = unanswered ? 0 : quiet + 1) {
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    }
  }
  const panel = () => body.slot("tool-editor-panel");
  /** Clicks on a button beside a tool. */
  const clickBeside = (name: string, label: string) =>
    step(() => body.find((node) => node.attributes["data-tool"] === idOf(name))!.click(label));
  const page = {
    open: (name: string) => clickBeside(name, "Edit"),
    type: (text: string) =>
      step(() =>
        panel()!
          .slot("code-editor-input")!
          .send("onChange", { target: { value: text } }),
      ),
    /** Clicks on a button of the open editor. */
    click: (label: string) => step(() => panel()!.click(label)),
    question: () => body.slot("confirm-dialog")?.textContent,
    confirm: () =>
      step(() => body.slot("confirm-dialog")!.slot("confirm-dialog-confirm")!.send("onClick", {})),
    cancel: () => step(() => body.slot("confirm-dialog")!.click("Cancel")),
    /** Whose script the open editor holds, the script itself once it has been read, and its badge. */
    shows: () =>
      panel() && [
        panel()!.slot("card-title")!.textContent,
        panel()!.slot("code-editor-input")?.value,
        panel()!.slot("badge")!.textContent,
      ],
    label: () => panel()!.slot("code-editor-label")!.textContent,
    async archive(name: string) {
      await clickBeside(name, "Archive");
      await step(() => body.slot("tools-archived")!.click("Archived tools1 archived"));
    },
    /** Asks for the archived tool to be deleted. */
    remove: () => step(() => body.slot("tool-archived-row")!.click("Delete")),
    notice: () => body.slot("tools-notice")?.textContent,
    error: () => body.slot("tools-error")?.textContent,
  };
  const machine = {
    disk: (name: string) => disk.get(idOf(name)),
    /**
     * Holds back the answer to the next read or write of a script until the returned function is
     * called, which makes it fail if it is given an error. A read finds what is there when it is
     * asked for, and a write changes that when it is answered.
     */
    hold(request: "read" | "write", name: string) {
      let answer!: (error?: string) => void;
      held.set(
        `/tools/script/${request} ${idOf(name)}`,
        new Promise((resolve) => (answer = resolve)),
      );
      return (error?: string) => step(() => answer(error));
    },
  };
  /** Edits the first script and saves it on a machine that answers only once it is told to. */
  async function startSaving() {
    await page.open("one");
    await page.type("one, edited");
    const answer = machine.hold("write", "one");
    await page.click("Save");
    return answer;
  }

  await step(() =>
    root.render(
      <StrictMode>
        <QueryClientProvider client={cache}>
          <MemoryRouter>
            <ToolsSettings />
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    ),
  );
  return { page, machine, startSaving, idOf };
}

type Page = Awaited<ReturnType<typeof openTools>>["page"];

const diskFull = "No space left on device";
const unsaved = ["Script — one", "one, edited", "Unsaved changes"];

test("a script that fails to save stays in its editor, and can be saved again", async (context) => {
  const { page, machine, startSaving } = await openTools(context);
  const answer = await startSaving();
  await answer(diskFull);
  assert.deepEqual(page.shows(), unsaved);
  assert.equal(page.error(), `Failed to save “one”: ${diskFull}`);

  await page.click("Save");
  assert.equal(machine.disk("one"), "one, edited");
  assert.deepEqual(page.shows(), ["Script — one", "one, edited", "Saved"]);
  assert.equal(page.notice(), "Saved script for “one”.");
  assert.equal(page.error(), undefined, "that was the try before");
});

for (const error of [undefined, diskFull])
  test(`a save that ${error ? "fails" : "is answered"} late leaves the script opened since alone, and names its own`, async (context) => {
    const { page, startSaving } = await openTools(context);
    const answer = await startSaving();
    await page.open("two");
    if (page.question()) await page.confirm();
    await page.type("two, edited");
    await answer(error);
    assert.deepEqual(page.shows(), ["Script — two", "two, edited", "Unsaved changes"]);
    assert.equal(page.notice(), error ? undefined : "Saved script for “one”.");
    assert.equal(page.error(), error && `Failed to save “one”: ${error}`);
  });

test("what is typed while a script is being saved is kept as unsaved", async (context) => {
  const { page, machine, startSaving } = await openTools(context);
  const answer = await startSaving();
  await page.type("one, edited twice");
  await answer();
  assert.deepEqual(page.shows(), ["Script — one", "one, edited twice", "Unsaved changes"]);
  assert.equal(machine.disk("one"), "one, edited");
});

test("a script that is opened again during its save shows what was saved", async (context) => {
  const { page, startSaving } = await openTools(context);
  const answer = await startSaving();
  await page.click("Close");
  if (page.question()) await page.confirm();
  await page.open("one");
  await answer();
  assert.deepEqual(page.shows(), ["Script — one", "one, edited", "Saved"]);
});

const waysOut: { way: string; leave: (page: Page) => Promise<void>; to?: string; asks: RegExp }[] =
  [
    { way: "another one", leave: (page) => page.open("two"), to: "two", asks: /^Leave “one” / },
    { way: "the same one", leave: (page) => page.open("one"), to: "one", asks: /^Reload “one” / },
    { way: "Reload", leave: (page) => page.click("Reload"), to: "one", asks: /^Reload “one” / },
    { way: "Close", leave: (page) => page.click("Close"), asks: /^Leave “one” / },
  ];

for (const { way, leave, to, asks } of waysOut)
  test(`${way}: the unsaved text of a script is only dropped once somebody says so`, async (context) => {
    const { page, machine } = await openTools(context);
    await page.open("one");
    await page.type("one, edited");
    await leave(page);
    assert.match(page.question() ?? "", asks);
    await page.cancel();
    assert.equal(page.question(), undefined);
    assert.deepEqual(page.shows(), unsaved);

    await leave(page);
    await page.confirm();
    assert.equal(page.question(), undefined);
    assert.deepEqual(page.shows(), to && [`Script — ${to}`, to, "Saved"]);
    assert.equal(machine.disk("one"), "one");
  });

test("a script that cannot be read is closed, and the error names its tool", async (context) => {
  const { page, machine } = await openTools(context);
  const answer = machine.hold("read", "one");
  await page.open("one");
  assert.deepEqual(page.shows(), ["Script — one", undefined, "Saved"], "it is still loading");
  await answer("linked tool file not found: /scripts/one.sh");
  assert.equal(page.shows(), undefined);
  assert.equal(page.error(), "Failed to read “one”: linked tool file not found: /scripts/one.sh");
});

test("an open script says which file it is", async (context) => {
  const { page, idOf } = await openTools(context);
  await page.open("one");
  assert.equal(page.label(), `/store/${idOf("one")}.sh`);
});

test("the script of a tool that is deleted is closed without a question", async (context) => {
  const { page } = await openTools(context);
  await page.open("one");
  await page.type("one, edited");
  await page.archive("one");
  assert.deepEqual(page.shows(), unsaved);
  await page.remove();
  assert.match(page.question() ?? "", /^Delete tool “one”\?/);
  await page.confirm();
  assert.equal(page.question(), undefined);
  assert.equal(page.shows(), undefined);
});
