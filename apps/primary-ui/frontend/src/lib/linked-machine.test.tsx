/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type MouseEvent } from "react";
import { createRoot } from "react-dom/client";
import {
  createPath,
  MemoryRouter,
  useLocation,
  useNavigate,
  type NavigateFunction,
} from "react-router-dom";

import { NodeSelector } from "../components/NodeSelector";
import { ChatSelectionProvider } from "./app-chat-selection";
import { setFilesSource, useFilesSource } from "./files-source";
import { setKnowledgeSource, useKnowledgeSources } from "./knowledge-source";
import { useLinkedMachine, useLinkedMachineSources } from "./linked-machine";
import { readTasksSources, setTasksSource, useTasksSources } from "./tasks-source";

/** As much of a DOM node as React draws the picker with and a test clicks. */
class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  parentNode?: FakeNode;
  children: FakeNode[] = [];
  onClicks: ((event: object) => void)[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  addEventListener(type: string, listener: (event: object) => void) {
    if (type === "click") this.onClicks.push(listener);
  }
  setAttribute() {}
  removeAttribute() {}
  focus() {}
  querySelector() {
    return null;
  }
  getBoundingClientRect() {
    return { left: 0, bottom: 0, height: 0 };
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
  get buttons(): FakeNode[] {
    return this.children.flatMap((child) => (child.tagName === "button" ? [child] : child.buttons));
  }
  click() {
    for (let node: FakeNode | undefined = this; node; node = node.parentNode)
      for (const listener of node.onClicks) listener({ type: "click", target: this });
  }
}

/** Follows a link from a chat to a single-machine page that draws only the picker of its topbar. */
async function openSinglePage(
  context: TestContext,
  link: string,
  useChoice: Parameters<typeof useLinkedMachine>[0],
) {
  const page = {} as { source: string | undefined; address: string; navigate: NavigateFunction };
  const document = {
    nodeType: 9,
    body: undefined as FakeNode | undefined,
    addEventListener() {},
    removeEventListener() {},
    createElement: (tag: string) => new FakeNode(document, tag),
    createElementNS: (_namespace: string, tag: string) => new FakeNode(document, tag),
    createTextNode: (text: string) => new FakeNode(document, "", text),
  };
  const topbar = new FakeNode(document, "div");
  const menu = (document.body = new FakeNode(document, "body"));
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      HTMLIFrameElement: class {},
    },
    // The fleet never answers. The picker then offers this machine and the one the page is on.
    fetch: () => new Promise(() => {}),
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  function Page() {
    const address = useLocation();
    page.source = useLinkedMachine(useChoice);
    page.address = createPath(address);
    page.navigate = useNavigate();
    return <NodeSelector pathname={address.pathname} />;
  }
  const root = createRoot(topbar as unknown as Element);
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
        <MemoryRouter initialEntries={["/chats/run-1", link]}>
          <ChatSelectionProvider>
            <Page />
          </ChatSelectionProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  const picker = {
    /** The machine or machines that the topbar names. */
    label: () => topbar.buttons[0].textContent,
    async pick(machine: string) {
      await act(async () => topbar.buttons[0].click());
      const item = menu.buttons.find((button) => button.textContent === machine);
      assert.ok(item, `the picker offers ${machine}`);
      await act(async () => item.click());
    },
  };
  return { page, picker };
}

/** Follows a link from a chat to a multi-machine page that draws only the picker of its topbar. */
async function openMultiPage(
  context: TestContext,
  link: string,
  useSources: Parameters<typeof useLinkedMachineSources>[0],
) {
  const page = {} as {
    sourceList: (string | undefined)[];
    address: string;
    navigate: NavigateFunction;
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
  const topbar = new FakeNode(document, "div");
  const menu = (document.body = new FakeNode(document, "body"));
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      HTMLIFrameElement: class {},
    },
    fetch: () => new Promise(() => {}),
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  function Page() {
    const address = useLocation();
    page.sourceList = useLinkedMachineSources(useSources).sourceList;
    page.address = createPath(address);
    page.navigate = useNavigate();
    return <NodeSelector pathname={address.pathname} />;
  }
  const root = createRoot(topbar as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    for (const forget of [setFilesSource, setKnowledgeSource, setTasksSource]) forget();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={["/chats/run-1", link]}>
          <ChatSelectionProvider>
            <Page />
          </ChatSelectionProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  const picker = {
    label: () => topbar.buttons[0].textContent,
    async toggle(machine: string) {
      if (menu.buttons.length === 0) await act(async () => topbar.buttons[0].click());
      const item = menu.buttons.find((button) => button.textContent === machine);
      assert.ok(item, `the picker offers ${machine}`);
      await act(async () => item.click());
    },
  };
  return { page, picker };
}

test("a machine picked on a single-machine page opened from a link replaces the link's: /files", async (context) => {
  const { page, picker } = await openSinglePage(
    context,
    "/files?path=notes.md&node=studio#L3",
    useFilesSource,
  );
  assert.equal(page.source, "studio");
  assert.equal(picker.label(), "studio");

  await picker.pick("This machine");
  assert.equal(page.address, "/files?path=notes.md#L3");
  assert.equal(page.source, undefined);
  assert.equal(picker.label(), "This machine");

  // Going back leads to the chat, not to the link's machine again.
  await act(async () => page.navigate(-1));
  assert.equal(page.address, "/chats/run-1");
});

test("the picker leaves a chat's address alone, which says whose conversation is open", async (context) => {
  const link = "/chats/run-2?node=studio";
  const { page, picker } = await openSinglePage(context, link, useFilesSource);
  assert.equal(picker.label(), "2 machines");
  await picker.pick("This machine");
  assert.equal(picker.label(), "studio");
  assert.equal(page.address, link);
});

for (const { link, useSources } of [
  { link: "/knowledge?base=team&node=studio", useSources: useKnowledgeSources },
  { link: "/tasks/T-1?node=studio", useSources: useTasksSources },
])
  test(`a multi-machine page includes the link's machine and lets machines toggle like chats: ${link}`, async (context) => {
    const { page, picker } = await openMultiPage(context, link, useSources);
    assert.deepEqual(page.sourceList, [undefined, "studio"]);
    assert.equal(picker.label(), "2 machines");

    // Unchecking "This machine" leaves studio selected and keeps the link's address.
    await picker.toggle("This machine");
    assert.deepEqual(page.sourceList, ["studio"]);
    assert.equal(picker.label(), "studio");
    assert.equal(page.address, link);

    // Re-checking "This machine" selects both machines again while the menu stays open.
    await picker.toggle("This machine");
    assert.deepEqual(page.sourceList, [undefined, "studio"]);
    assert.equal(picker.label(), "2 machines");

    // Unchecking "studio" removes it without the address re-adding it.
    await picker.toggle("studio");
    assert.deepEqual(page.sourceList, [undefined]);
    assert.equal(picker.label(), "This machine");
  });

/** Clicks a link to a task of `source`. Whether an address opens then, and where, is up to the test. */
function clickTaskLink(href: string, source?: string, keys: { metaKey?: boolean } = {}) {
  const click = { button: 0, currentTarget: { href, target: "" }, ...keys };
  setTasksSource.linkHandlers(source).onClick(click as MouseEvent<HTMLAnchorElement>);
}

test("a reference opened in another tab leaves a multi-machine page's selection untouched", async (context) => {
  const { page, picker } = await openMultiPage(context, "/tasks/T-1?node=studio", useTasksSources);
  await picker.toggle("This machine");
  assert.deepEqual(page.sourceList, ["studio"]);

  await act(async () => clickTaskLink("/tasks/T-9?node=server", "server", { metaKey: true }));
  assert.deepEqual(page.sourceList, ["studio"]);
  assert.equal(picker.label(), "studio");
  await act(async () => page.navigate("/tasks"));
  assert.deepEqual(page.sourceList, ["studio"]);
});

test("clicking a task reference in the same tab adds its machine to the selection", async (context) => {
  const { page, picker } = await openMultiPage(context, "/tasks/T-1?node=studio", useTasksSources);
  await picker.toggle("This machine");
  assert.deepEqual(readTasksSources(), { local: false, nodes: ["studio"] });

  await act(async () => {
    clickTaskLink("/tasks/T-9?node=server", "server");
    page.navigate("/tasks/T-9?node=server");
  });
  assert.deepEqual(page.sourceList, ["server", "studio"]);
  assert.equal(picker.label(), "2 machines");
});
