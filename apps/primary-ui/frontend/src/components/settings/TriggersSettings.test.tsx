/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useNavigate, type NavigateFunction } from "react-router-dom";

import {
  newTriggerHref,
  triggerHref,
  triggersKey,
  type SaveTrigger,
  type Trigger,
} from "../../lib/triggers";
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
  /** What it was asked to save. */
  saves: SaveTrigger[] = [];
  /** Whether it predates the stamp on a save, and so accepts every one. */
  older = false;
  /** Whether its answers to saves get lost on the way. */
  unheard = false;
  /** Whether it fails to say which triggers it has. */
  silent = false;
  /** Why it runs nothing by hand, if it does not. */
  refusal?: string;
  private now = hook.updated_at;
  private asked = 0;
  private held?: Promise<void>;

  /** Stores a definition a minute after the one before it. */
  store(definition: Partial<Trigger> & { name: string }) {
    const { name } = definition;
    const before = this.triggers.find((trigger) => trigger.name === name) ?? hook;
    const stored = { ...before, ...definition, updated_at: (this.now += 60) };
    const extra = { ...stored.extra };
    // Another relay gives the trigger another endpoint. Otherwise it is the one the save carries.
    if (extra.relay && extra.relay !== before.extra?.relay)
      extra.relay_endpoint = `on-${extra.relay}`;
    // Settings are listed by name, whatever order they came in.
    stored.extra = Object.fromEntries(Object.entries(extra).sort());
    this.triggers = [...this.triggers.filter((trigger) => trigger.name !== name), stored];
  }

  private save({ expected_updated_at: expected, ...definition }: SaveTrigger) {
    const current = this.triggers.find((trigger) => trigger.name === definition.name);
    const met = expected === 0 ? !current : expected === current?.updated_at;
    if (expected !== undefined && !met && !this.older) return false;
    this.store(definition);
    return true;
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
        return this.silent ? [502, { error: "no answer" }] : [200, state];
      case "/triggers/save":
        this.saves.push(body);
        if (!this.save(body)) return [409, { error: `trigger ${body.name} is not as it was` }];
        if (this.unheard) throw new TypeError("Failed to fetch");
        return [200, { ...state, triggers: this.triggers }];
      case "/triggers/delete":
        this.triggers = this.triggers.filter((trigger) => trigger.name !== body.name);
        return [200, { ...state, triggers: this.triggers }];
      case "/triggers/fire":
        return this.refusal ? [409, { error: this.refusal }] : [200, { message: "Fired.", state }];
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
    const [status, data] = this.answer(path, body);
    if (path === "/triggers/save") await this.held;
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
  "aria-label"?: string;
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
  showModal() {}
  close() {}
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
  /** The props React drew the node with: it hears typing and picks an option only in a real DOM. */
  get props(): { value: string; onChange: (event: object) => void } {
    return Object.entries(this).find(([key]) => key.startsWith("__reactProps$"))![1];
  }
}

const storage = () => ({ getItem: () => null, setItem() {} });

/** Opens pages of the triggers of `machine` one after the other, and stays on the last. */
async function openTriggers(context: TestContext, machine: Machine, ...addresses: string[]) {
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
    HTMLElement: class {},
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
  let navigate!: NavigateFunction;
  function Triggers() {
    navigate = useNavigate();
    return <TriggersSettings />;
  }
  await step(() =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter initialEntries={addresses}>
          <Triggers />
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
  const canPress = (label: string) => labelled("button", label).disabled === undefined;
  const submit = () => step(() => get("a form", (node) => node.tagName === "form").fire("submit"));
  return {
    step,
    /** The list is read again, as it is every five seconds. */
    poll: () => step(() => cache.refetchQueries({ queryKey: triggersKey() })),
    text: (slot: string) => tab.find((node) => node["data-slot"] === slot)?.textContent,
    value(name: string) {
      const node = field(name);
      return node.tagName === "select" ? node.props.value : node.value;
    },
    type: (name: string, value: string) =>
      step(() => {
        const node = field(name);
        node.value = value;
        node.props.onChange({ target: node, currentTarget: node });
      }),
    follow: (label: string) => step(() => labelled("a", label).fire("click")),
    back: () => step(() => navigate(-1)),
    /** Turns a trigger on or off in the list. */
    flip: (name: string) =>
      step(() =>
        get(`a switch for ${name}`, (node) => node["aria-label"] === `${name} enabled`).fire(
          "click",
        ),
      ),
    submit,
    canPress,
    press(label: string) {
      const button = labelled("button", label);
      assert.ok(canPress(label), `${label} can be pressed`);
      return button.type === "submit" ? submit() : step(() => button.fire("click"));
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
  // The list has the save before its answer is here. It is nobody else's.
  await page.poll();
  assert.equal(machine.triggers[0].code, "echo one");
  assert.equal(page.text("trigger-form-notice"), undefined);
  await page.step(answer);
  assert.equal(page.value("code"), "echo two");
  await page.press("Save changes");
  assert.equal(machine.triggers[0].code, "echo two");
});

test("another trigger's page starts with that trigger's definition", async (context) => {
  const machine = new Machine();
  machine.store({ name: "nightly", code: "echo night" });
  const addresses = ["deploy-hook", "nightly"].map((name) => triggerHref(name));
  const page = await openTriggers(context, machine, ...addresses);
  await page.type("code", "echo day");
  await page.back();
  assert.equal(page.value("name"), "deploy-hook");
  assert.equal(page.value("code"), "echo deploy");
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
  machine.refusal = "trigger `deploy-hook` is still running";
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.press("Fire once");
  assert.equal(page.text("trigger-form-error"), machine.refusal);
  assert.equal(page.text("trigger-error"), undefined);

  await page.follow("Log");
  await page.press("Fire once");
  assert.equal(page.text("trigger-error"), machine.refusal);
});

const changed = "This trigger was changed since you opened it.";
const deleted = "This trigger was deleted since you opened it. Create it again to keep your edits.";
const secretGone = `${deleted} Its secret is gone: enter one, or anyone can call the webhook.`;

test("a save over somebody else's change is refused and keeps what was typed", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  // The page has not heard of it yet.
  machine.store({ name: "deploy-hook", code: "echo theirs" });
  await page.press("Save changes");
  assert.equal(machine.saves[0].expected_updated_at, hook.updated_at);
  assert.equal(machine.triggers[0].code, "echo theirs");
  assert.equal(page.value("code"), "echo mine");
  assert.equal(page.text("trigger-form-notice"), changed);
  assert.equal(page.text("trigger-form-error"), undefined, "it is said once");

  await page.press("Save anyway");
  assert.equal(machine.triggers[0].code, "echo mine");
  assert.equal(page.text("trigger-form-notice"), undefined);
  assert.equal(page.text("trigger-notice"), "Saved “deploy-hook”.");
});

test("Save anyway replaces the version that the page tells of, and no later one", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  machine.store({ name: "deploy-hook", code: "echo theirs" });
  await page.poll();
  machine.store({ name: "deploy-hook", code: "echo theirs again" });
  await page.press("Save anyway");
  assert.equal(machine.triggers[0].code, "echo theirs again");
  assert.equal(page.value("code"), "echo mine");
  assert.equal(page.text("trigger-form-notice"), changed);
  assert.equal(page.text("trigger-notice"), undefined, "nothing is saved");

  await page.press("Save anyway");
  assert.equal(machine.triggers[0].code, "echo mine");
  assert.equal(page.text("trigger-form-notice"), undefined);
});

test("Save anyway does not bring a deleted trigger back without its secret", async (context) => {
  const machine = new Machine();
  machine.store({ name: "deploy-hook", hook_secret_status: "inline" });
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  machine.store({ name: "deploy-hook", code: "echo theirs" });
  await page.poll();
  machine.triggers = [];
  await page.press("Save anyway");
  assert.equal(machine.triggers.length, 0);
  assert.equal(page.value("code"), "echo mine");
  assert.equal(page.text("trigger-status"), "Deleted");
  assert.equal(page.text("trigger-form-notice"), secretGone);
});

test("Save anyway keeps the address that the relay has given the trigger since", async (context) => {
  const machine = new Machine();
  machine.store({ name: "deploy-hook", extra: { relay: "public-eu" } });
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  // The answer to a save gets lost, and by the time the list shows what it did, more is typed.
  await page.type("relay", "public-us");
  machine.unheard = true;
  await page.press("Save changes");
  machine.unheard = false;
  await page.type("code", "echo mine");
  await page.poll();
  assert.equal(page.text("trigger-form-notice"), changed);
  await page.press("Save anyway");
  assert.equal(machine.triggers[0].code, "echo mine");
  assert.equal(machine.triggers[0].extra?.relay_endpoint, "on-public-us");
  assert.equal(page.value("trigger-relay-url"), "https://us.webhooks.withadi.dev/h/on-public-us");
  assert.equal(page.canPress("Save changes"), false, "it is saved");

  // Between two looks at the list, the trigger is deleted and created again.
  await page.type("code", "echo mine again");
  machine.store({
    name: "deploy-hook",
    extra: { relay: "public-us", relay_endpoint: "another" },
  });
  await page.poll();
  await page.press("Save anyway");
  assert.equal(machine.triggers[0].code, "echo mine again");
  assert.equal(machine.triggers[0].extra?.relay_endpoint, "another");
  assert.equal(page.value("trigger-relay-url"), "https://us.webhooks.withadi.dev/h/another");
  assert.equal(page.canPress("Save changes"), false, "it is saved");
});

test("the new version is loaded only when that is asked for", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  machine.store({ name: "deploy-hook", code: "echo theirs" });
  await page.poll();
  assert.equal(page.value("code"), "echo mine");
  assert.equal(page.text("trigger-form-notice"), changed);
  // A save would still name the version the edits were made to, not the one in the list by now.
  assert.equal(page.canPress("Save changes"), false);
  await page.submit();
  assert.equal(machine.saves[0].expected_updated_at, hook.updated_at);
  assert.equal(machine.triggers[0].code, "echo theirs");

  await page.press("Load the new version");
  assert.equal(page.value("code"), "echo theirs");
  assert.equal(page.text("trigger-form-notice"), undefined);
  await page.type("code", "echo both");
  await page.press("Save changes");
  assert.equal(machine.triggers[0].code, "echo both");
});

test("an older machine takes every save, so the page itself asks about a change it knows of", async (context) => {
  const machine = new Machine();
  machine.older = true;
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  machine.store({ name: "deploy-hook", code: "echo theirs" });
  await page.press("Save changes");
  assert.equal(machine.triggers[0].code, "echo mine", "as before");
  assert.equal(page.text("trigger-notice"), "Saved “deploy-hook”.");

  await page.type("code", "echo mine again");
  machine.store({ name: "deploy-hook", code: "echo theirs again" });
  await page.poll();
  assert.equal(page.text("trigger-form-notice"), changed);
  assert.equal(page.canPress("Save changes"), false);
});

test("a refusal is shown when the list cannot say what has changed", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  machine.store({ name: "deploy-hook", code: "echo theirs" });
  machine.silent = true;
  await page.press("Save changes");
  assert.equal(page.text("trigger-form-error"), "trigger deploy-hook is not as it was");
});

test("a definition written by hand has no stamp to check a save against", async (context) => {
  const machine = new Machine();
  machine.triggers = [{ ...hook, updated_at: 0 }];
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  await page.press("Save changes");
  assert.equal(machine.triggers[0].code, "echo mine");

  await page.type("code", "echo mine again");
  machine.triggers = [{ ...hook, updated_at: 0, code: "echo by hand" }];
  await page.poll();
  await page.press("Save anyway");
  assert.equal(machine.triggers[0].code, "echo mine again");
});

test("a change is noticed by the stamp alone, and without it", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  // A project got another name, and the triggers filed under it follow.
  machine.triggers = [{ ...hook, project: "site" }];
  await page.poll();
  assert.equal(page.value("project"), "site");
  await page.type("code", "echo mine");
  machine.triggers = [{ ...hook, project: "website" }];
  await page.poll();
  assert.equal(page.text("trigger-form-notice"), changed);
  await page.press("Save anyway");
  assert.equal(page.text("trigger-form-notice"), undefined);

  // Another secret is no difference that the page is told of.
  await page.type("code", "echo mine again");
  machine.store({ name: "deploy-hook" });
  await page.press("Save changes");
  assert.equal(page.text("trigger-form-notice"), changed);
});

test("undoing the edits does not swap the text for the new version", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  machine.store({ name: "deploy-hook", code: "echo theirs" });
  await page.poll();
  await page.type("code", "echo deploy");
  await page.poll();
  assert.equal(page.value("code"), "echo deploy");
  assert.equal(page.text("trigger-form-notice"), changed);
});

test("a save whose answer got lost is not taken for somebody else's", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  machine.unheard = true;
  await page.press("Save changes");
  assert.equal(page.text("trigger-form-error"), "Failed to fetch");
  machine.unheard = false;
  await page.press("Save changes");
  assert.equal(page.text("trigger-form-notice"), undefined);
  assert.equal(page.text("trigger-form-error"), undefined);
  assert.equal(page.canPress("Save changes"), false, "it is saved");
});

test("a save that got the trigger a new address is not taken for somebody else's either", async (context) => {
  const machine = new Machine();
  machine.store({ name: "deploy-hook", extra: { relay: "public-eu" } });
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("relay", "enterprise-eu");
  await page.type("licence_code", "a licence");
  machine.unheard = true;
  await page.press("Save changes");
  machine.unheard = false;
  await page.poll();
  assert.equal(page.text("trigger-form-notice"), undefined);
  assert.equal(page.canPress("Save changes"), false, "it is saved");
  assert.equal(
    page.value("trigger-relay-url"),
    "https://eu.ent.webhooks.withadi.dev/h/on-enterprise-eu",
  );
});

test("a new trigger does not replace the one that has its name", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, newTriggerHref);
  await page.type("name", "Deploy-Hook");
  await page.type("kind", "webhook");
  await page.press("Create trigger");
  assert.equal(
    page.text("trigger-form-error"),
    "A trigger named “deploy-hook” already exists. Open that one, or pick another name.",
  );
  assert.equal(machine.saves.length, 0);

  // This one was created since the page last read the list.
  await page.type("name", "nightly");
  machine.store({ name: "nightly", code: "echo theirs" });
  await page.press("Create trigger");
  assert.equal(machine.saves[0].expected_updated_at, 0);
  assert.equal(page.text("trigger-form-error"), "trigger nightly is not as it was");

  await page.type("name", "weekly");
  await page.press("Create trigger");
  assert.equal(page.text("trigger-notice"), "Created “weekly”.");
  assert.deepEqual(
    machine.triggers.map((trigger) => [trigger.name, trigger.code]),
    [
      ["deploy-hook", "echo deploy"],
      ["nightly", "echo theirs"],
      ["weekly", ""],
    ],
  );
});

test("a trigger deleted elsewhere leaves its form while that has edits", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  machine.triggers = [];
  await page.press("Save changes");
  assert.equal(machine.triggers.length, 0, "the save was meant for a trigger that is there");
  assert.equal(page.value("code"), "echo mine");
  assert.equal(page.text("trigger-status"), "Deleted");
  assert.equal(page.text("trigger-form-notice"), deleted);

  // Undoing the edits is no reason to take the form away.
  await page.type("code", "echo deploy");
  assert.equal(page.canPress("Create trigger"), true);
  await page.type("code", "echo mine");
  await page.press("Create trigger");
  assert.equal(machine.saves[1].expected_updated_at, 0);
  assert.equal(machine.triggers[0].code, "echo mine");
  assert.equal(page.text("trigger-notice"), "Created “deploy-hook”.");
  assert.equal(page.text("trigger-status"), "Listening");
  assert.equal(page.text("trigger-form-notice"), undefined);
  assert.equal(page.canPress("Save changes"), false);
  await page.follow("Log");
  assert.equal(page.text("trigger-notice"), undefined, "the message stays with the form");

  machine.triggers = [];
  await page.poll();
  assert.match(page.text("trigger-missing")!, /^No trigger named “deploy-hook”/);
  assert.equal(page.text("trigger-form"), undefined);
});

test("edits behind the log of a trigger that is deleted elsewhere come to the front", async (context) => {
  const machine = new Machine();
  machine.store({ name: "deploy-hook", hook_secret_status: "inline" });
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  await page.follow("Log");
  machine.triggers = [];
  await page.poll();
  assert.equal(page.value("code"), "echo mine");
  assert.equal(page.text("trigger-form-notice"), secretGone);

  await page.press("Create trigger");
  assert.equal(page.value("code"), "echo mine", "the form is still in front");
  assert.equal(page.text("trigger-notice"), "Created “deploy-hook”.");
  await page.follow("Log");
  assert.equal(page.text("trigger-notice"), undefined);
});

test("the question about deleting a trigger goes away with it", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref("deploy-hook"));
  await page.type("code", "echo mine");
  await page.press("Delete…");
  assert.match(page.text("confirm-dialog")!, /^Delete deploy-hook/);
  machine.triggers = [];
  await page.poll();
  assert.equal(page.text("confirm-dialog"), undefined);
  machine.unheard = true;
  await page.press("Create trigger");
  assert.equal(page.text("trigger-form-error"), "Failed to fetch");
  await page.poll();
  assert.equal(page.text("trigger-status"), "Listening", "it is there again");
  assert.equal(page.text("confirm-dialog"), undefined);

  await page.type("code", "echo more");
  await page.press("Delete…");
  await page.press("Delete trigger");
  assert.equal(page.text("trigger-notice"), "Deleted “deploy-hook”.");
  assert.match(page.text("triggers-empty")!, /^No triggers on this machine yet/);
});

test("a switch in the list does not undo what was saved since the list was read", async (context) => {
  const machine = new Machine();
  const page = await openTriggers(context, machine, triggerHref());
  machine.store({ name: "deploy-hook", code: "echo theirs" });
  await page.flip("deploy-hook");
  assert.equal(machine.saves[0].expected_updated_at, hook.updated_at);
  assert.equal(page.text("trigger-error"), "trigger deploy-hook is not as it was");
  assert.equal(machine.triggers[0].code, "echo theirs");

  await page.flip("deploy-hook");
  assert.equal(machine.triggers[0].enabled, false);
  assert.equal(machine.triggers[0].code, "echo theirs");
  assert.equal(page.text("trigger-status"), "Disabled");
});
