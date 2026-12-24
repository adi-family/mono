/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { triggerHref, triggersKey, type SaveTrigger, type Trigger } from "../../lib/triggers";
import { TriggersSettings } from "./TriggersSettings";

const hook: Trigger = {
  name: "deploy-hook",
  kind: "webhook",
  runtime: "sh",
  code: "echo deploy",
  enabled: true,
  created_at: 1_700_000_000,
  updated_at: 1_700_000_000,
};

/** A machine whose triggers other people and agents save as well. */
class Machine {
  triggers = [hook];
  /** Why it runs nothing by hand, if it does not. */
  refusal?: string;
  private asked = 0;
  private held?: Promise<void>;

  /** Stores a definition a minute after the one before it. */
  store(definition: Partial<SaveTrigger> & { name: string }) {
    const { name } = definition;
    const before = this.triggers.find((trigger) => trigger.name === name) ?? hook;
    const stored = { ...before, ...definition, updated_at: before.updated_at + 60 };
    const relay = stored.extra?.relay;
    // Another relay gives the trigger another endpoint. Otherwise it is the one the save carries.
    if (relay && relay !== before.extra?.relay)
      stored.extra = { ...stored.extra, relay_endpoint: `on-${relay}` };
    this.triggers = [...this.triggers.filter((trigger) => trigger.name !== name), stored];
  }

  /** Keeps the answers to saves back until the function it returns is called. */
  hold() {
    let release = () => {};
    this.held = new Promise((resolve) => {
      release = resolve;
    });
    return release;
  }

  private answer(path: string, body: SaveTrigger): [status: number, data: object] {
    const state = { triggers: this.triggers, kinds: [{ id: "webhook", label: "On a call" }] };
    switch (path) {
      case "/triggers":
        return [200, state];
      case "/triggers/save":
        this.store(body);
        return [200, { ...state, triggers: this.triggers }];
      case "/triggers/fire":
        return this.refusal ? [400, { error: this.refusal }] : [200, { message: "Fired.", state }];
      case "/triggers/log":
        return [200, { name: body.name, fired: true, output: "It ran." }];
      case "/projects":
        return [200, { projects: [] }];
      default:
        return [404, { error: "not found" }];
    }
  }

  readonly fetch = async (url: string, init?: RequestInit) => {
    this.asked += 1;
    const path = url.replace("/api/app", "");
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (path === "/triggers/save") await this.held;
    const [status, data] = this.answer(path, body);
    return Response.json(data, { status });
  };

  /** Lets go of the event loop until the page has nothing more to ask or to draw. */
  async settle() {
    for (let quiet = 0, asked = this.asked; quiet < 4; quiet += 1) {
      await act(async () => new Promise((resolve) => setTimeout(resolve)));
      if (asked !== this.asked) quiet = 0;
      asked = this.asked;
    }
  }
}

/** As much of a DOM node as React draws the page with and a test reads back and fills in. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style: { display?: string } = {};
  options = [];
  value = "";
  // Attributes are kept as properties, which is where React puts some of them itself.
  name?: string;
  type?: string;
  hidden?: string;
  disabled?: string;
  "data-slot"?: string;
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
  removeEventListener() {}
  setAttribute(name: string, value: string) {
    Object.assign(this, { [name]: value });
  }
  removeAttribute(name: string) {
    Object.assign(this, { [name]: undefined });
  }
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
  /** The first node that matches, of those a person sees. */
  find(matches: (node: FakeNode) => boolean): FakeNode | undefined {
    for (const child of this.children) {
      if (child.hidden !== undefined || child.style.display === "none") continue;
      const found = matches(child) ? child : child.find(matches);
      if (found) return found;
    }
    return undefined;
  }
  fire(type: string) {
    const event = { type, target: this, button: 0, preventDefault() {} };
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const on of node.listeners) if (on.type === type) on.listener(event);
  }
  /** The props React drew the node with: it hears typing only from a real DOM. */
  get props(): Record<string, (event: object) => void> {
    return Object.entries(this).find(([key]) => key.startsWith("__reactProps$"))![1];
  }
}

const storage = () => ({ getItem: () => null, setItem() {} });

/** Opens a page of the triggers of `machine`. */
async function openTriggers(context: TestContext, machine: Machine, address: string) {
  const document = {
    nodeType: 9,
    body: undefined as FakeNode | undefined,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
  };
  // The page's messages go to the body, the rest to the root. Here both are the tab.
  const tab = (document.body = new FakeNode(document, "div"));
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      localStorage: storage(),
      sessionStorage: storage(),
      // A message stays until the page takes it back.
      setTimeout: () => 0,
      clearTimeout() {},
    },
    fetch: machine.fetch,
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const cache = new QueryClient();
  const root = createRoot(tab as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  async function step(action: () => unknown) {
    await act(async () => void action());
    await machine.settle();
  }
  await step(() =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter initialEntries={[address]}>
          <TriggersSettings />
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );

  const get = (what: string, matches: (node: FakeNode) => boolean) => {
    const node = tab.find(matches);
    assert.ok(node, `the page shows ${what}`);
    return node;
  };
  const labelled = (tag: string, label: string) =>
    get(`${tag} ${label}`, (node) => node.tagName === tag && node.textContent === label);
  const field = (name: string) =>
    get(`a field ${name}`, (node) => node.name === name || node["data-slot"] === name);
  return {
    step,
    /** The list is read again, as it is every five seconds. */
    poll: () => step(() => cache.refetchQueries({ queryKey: triggersKey() })),
    text: (slot: string) => tab.find((node) => node["data-slot"] === slot)?.textContent,
    value: (name: string) => field(name).value,
    type: (name: string, value: string) =>
      step(() => {
        const node = field(name);
        node.value = value;
        node.props.onChange({ target: node, currentTarget: node });
      }),
    follow: (label: string) => step(() => labelled("a", label).fire("click")),
    press(label: string) {
      const button = labelled("button", label);
      assert.equal(button.disabled, undefined, `${label} can be pressed`);
      if (button.type !== "submit") return step(() => button.fire("click"));
      let form = button;
      while (form.tagName !== "form") form = form.parentNode!;
      return step(() => form.fire("submit"));
    },
  };
}

test("what was typed into a trigger is still there after a look at its log", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo changed");
  await page.follow("Log");
  assert.match(page.text("trigger-log")!, /It ran\./);
  assert.equal(page.text("trigger-form"), undefined, "the log is alone on the page");

  await page.follow("Definition");
  assert.equal(page.text("trigger-log"), undefined);
  assert.equal(page.value("code"), "echo changed");
  await page.press("Save changes");
  assert.equal(machine.triggers[0].code, "echo changed");
});

test("a form without edits shows what was saved elsewhere while the log was open", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook", "log"));
  machine.store({ name: "deploy-hook", code: "echo theirs", description: "Theirs" });
  await page.poll();
  await page.follow("Definition");
  assert.equal(page.value("code"), "echo theirs");
  assert.equal(page.value("description"), "Theirs");

  // So does one whose edits have been saved.
  await page.type("code", "echo mine");
  await page.press("Save changes");
  await page.follow("Log");
  machine.store({ name: "deploy-hook", code: "echo theirs again" });
  await page.poll();
  await page.follow("Definition");
  assert.equal(page.value("code"), "echo theirs again");
});

test("what is typed while a save is under way is still there to save", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo one");
  const answer = machine.hold();
  await page.press("Save changes");
  await page.type("code", "echo two");
  await page.step(answer);
  assert.equal(machine.triggers[0].code, "echo one");
  assert.equal(page.value("code"), "echo two");
  await page.press("Save changes");
  assert.equal(machine.triggers[0].code, "echo two");
});

test("a saved form has the address the relay gave the trigger, and the next save keeps it", async (context) => {
  const machine = new Machine();
  machine.store({ name: "deploy-hook", extra: { relay: "public-eu" } });
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  assert.equal(page.value("trigger-relay-url"), "https://eu.webhooks.withadi.dev/h/on-public-eu");
  await page.type("relay", "public-us");
  await page.press("Save changes");
  assert.equal(page.value("trigger-relay-url"), "https://us.webhooks.withadi.dev/h/on-public-us");

  await page.type("code", "echo changed");
  await page.press("Save changes");
  assert.equal(machine.triggers[0].extra?.relay_endpoint, "on-public-us");
});

test("a failure is shown over the log while the log is open", async (context) => {
  const machine = new Machine();
  machine.refusal = "trigger `deploy-hook` has no code block to run";
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.press("Fire once");
  assert.equal(page.text("trigger-form-error"), machine.refusal);
  assert.equal(page.text("trigger-error"), undefined);

  await page.follow("Log");
  await page.press("Fire once");
  assert.equal(page.text("trigger-error"), machine.refusal);
});
