/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { act, useState } from "react";
import { createRoot } from "react-dom/client";

import { SystemPromptField } from "./SystemPromptField";

const stored = "You review code.";
const changed = "You review code. Be brief.";
const theirs = "You review code. Run the tests first.";

/** As much of a DOM node as React draws the editor with and a test fills in. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  value = "";
  open = false;
  // Attributes are kept as properties, which is where React puts some of them itself.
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
  setAttribute(name: string, value: string) {
    Object.assign(this, { [name]: value });
  }
  removeAttribute() {}
  focus() {}
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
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
  find(matches: (node: FakeNode) => boolean): FakeNode | undefined {
    for (const child of this.children) {
      const found = matches(child) ? child : child.find(matches);
      if (found) return found;
    }
    return undefined;
  }
  async fire(type: string, fields = {}) {
    const event = { type, target: this, button: 0, preventDefault() {}, ...fields };
    await act(async () => {
      for (let node: FakeNode | undefined = this; node; node = node.parentNode)
        for (const on of node.listeners) if (on.type === type) on.listener(event);
    });
  }
  /** The props React drew the node with: it hears typing only from a real DOM. */
  get props(): Record<string, (event: object) => void> {
    return Object.entries(this).find(([key]) => key.startsWith("__reactProps$"))![1];
  }
}

/** Opens the editor on the prompt in an agent's form. */
async function openEditor(context: TestContext) {
  const document = {
    nodeType: 9,
    addEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
  };
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: { HTMLIFrameElement: class {} },
    HTMLElement: class {},
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  const page = new FakeNode(document, "div");
  let prompt = "";
  let setPrompt!: (prompt: string) => void;
  function Form() {
    const [value, setValue] = useState(stored);
    prompt = value;
    setPrompt = setValue;
    return <SystemPromptField value={value} onChange={setValue} />;
  }
  const root = createRoot(page as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  await act(async () => root.render(<Form />));

  const dialog = (slot: string) => page.find((node) => node["data-slot"] === slot);
  const editor = () => dialog("system-prompt-dialog");
  const question = () => dialog("confirm-dialog");
  /** A modal dialog leaves nothing else on the page to use. */
  const top = () => question() ?? editor() ?? page;
  const get = (what: string, matches: (node: FakeNode) => boolean) => {
    const node = top().find(matches);
    assert.ok(node, `there is ${what}`);
    return node;
  };
  const textarea = () => get("a text area", (node) => node.tagName === "textarea");
  const opened = {
    /** The prompt that the form has. */
    prompt: () => prompt,
    /** The form is filled in again, because somebody else has saved the agent. */
    refill: (text: string) => act(async () => setPrompt(text)),
    /** The prompt that the editor shows. */
    text: () => textarea().value,
    isOpen: () => Boolean(editor()),
    isModal: () => editor()?.open,
    question: () => question()?.["aria-label"],
    async type(text: string) {
      const target = textarea();
      target.value = text;
      await act(async () => target.props.onChange({ target, currentTarget: target }));
    },
    commandEnter: () => textarea().fire("keydown", { key: "Enter", metaKey: true }),
    /** As with the keyboard: it makes a click, but no press of the mouse. */
    press: (label: string) =>
      get(
        `a button ${label}`,
        (node) =>
          node.tagName === "button" && (node["aria-label"] === label || node.textContent === label),
      ).fire("click"),
    escape: () => top().fire("cancel"),
    /** Presses the mouse in the text, or else on the backdrop, and lets go over the backdrop. */
    async releaseOutside(pressed?: "in the text") {
      await (pressed ? textarea() : top()).fire("pointerdown");
      // A click is on the innermost element around both ends, and the backdrop is the dialog itself.
      await top().fire("click");
    },
    /** Closes the editor as the browser does by itself, without asking the page. */
    closeByForce: () => editor()?.close(),
  };
  await opened.press("Edit prompt");
  assert.equal(opened.isModal(), true);
  return opened;
}

for (const [way, leave] of Object.entries<
  (page: Awaited<ReturnType<typeof openEditor>>) => Promise<void>
>({
  "a click outside": (page) => page.releaseOutside(),
  Escape: (page) => page.escape(),
  "the X": (page) => page.press("Close"),
})) {
  test(`${way} closes an editor without changes at once`, async (context) => {
    const page = await openEditor(context);
    await leave(page);
    assert.equal(page.question(), undefined);
    assert.equal(page.isOpen(), false);
  });

  test(`${way} asks before it drops changes to the prompt`, async (context) => {
    const page = await openEditor(context);
    await page.type(changed);
    await leave(page);
    assert.equal(page.question(), "Discard your changes to the prompt?");
    await page.escape();
    assert.equal(page.question(), undefined, "Escape closes the question");
    assert.equal(page.isOpen(), true, "and nothing else");

    await leave(page);
    await page.press("Cancel");
    await page.press("Apply");
    assert.equal(page.prompt(), changed);
    assert.equal(page.isOpen(), false);
  });

  test(`${way} drops changes to the prompt when that is confirmed`, async (context) => {
    const page = await openEditor(context);
    await page.type(changed);
    await leave(page);
    await page.press("Discard changes");
    assert.equal(page.question(), undefined);
    assert.equal(page.isOpen(), false);
    assert.equal(page.prompt(), stored);
  });
}

test("text can be selected past the edge of the editor", async (context) => {
  const page = await openEditor(context);
  await page.releaseOutside("in the text");
  assert.equal(page.isOpen(), true);
  await page.type(changed);
  await page.releaseOutside("in the text");
  assert.equal(page.isOpen(), true);
  assert.equal(page.question(), undefined);
});

test("a button used with the keyboard is no click outside, even after one", async (context) => {
  const page = await openEditor(context);
  await page.type(changed);
  await page.releaseOutside();
  await page.press("Cancel");
  await page.press("Edit");
  assert.equal(page.question(), undefined);
});

test("Cancel, Apply and ⌘↵ say what to do with the changes, so they ask nothing", async (context) => {
  const page = await openEditor(context);
  await page.type(changed);
  await page.press("Cancel");
  assert.equal(page.isOpen(), false);
  assert.equal(page.prompt(), stored);

  await page.press("Edit prompt");
  await page.type(changed);
  await page.press("Apply");
  assert.equal(page.isOpen(), false);
  assert.equal(page.prompt(), changed);

  await page.press("Edit prompt");
  await page.type(stored);
  await page.commandEnter();
  assert.equal(page.isOpen(), false);
  assert.equal(page.prompt(), stored);
});

test("an editor without changes follows the form when that is filled in again", async (context) => {
  const page = await openEditor(context);
  await page.refill(theirs);
  assert.equal(page.text(), theirs);
  await page.press("Close");
  assert.equal(page.question(), undefined);
  assert.equal(page.isOpen(), false);

  // Changes that were undone are none.
  await page.press("Edit prompt");
  await page.type(changed);
  await page.type(theirs);
  await page.refill(stored);
  await page.commandEnter();
  assert.equal(page.prompt(), stored);
});

test("changes stay when the form is filled in again, and are asked about", async (context) => {
  const page = await openEditor(context);
  await page.type(changed);
  await page.refill(theirs);
  assert.equal(page.text(), changed);
  await page.press("Close");
  assert.equal(page.question(), "Discard your changes to the prompt?");
  await page.press("Cancel");
  await page.press("Apply");
  assert.equal(page.prompt(), changed);
});

test("an editor that the browser closed by force is modal again after the question", async (context) => {
  const page = await openEditor(context);
  await page.type(changed);
  await page.escape();
  page.closeByForce();
  await page.press("Cancel");
  assert.equal(page.isModal(), true);
  await page.press("Apply");
  assert.equal(page.prompt(), changed);
});
