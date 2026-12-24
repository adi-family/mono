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
import { setKnowledgeSource, useKnowledgeSource } from "./knowledge-source";
import { useLinkedMachine } from "./linked-machine";
import { readTasksSource, setTasksSource, useTasksSource } from "./tasks-source";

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

/** Follows a link from a chat to a page that draws only the picker of its topbar. */
async function openPage(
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

for (const { link, next, useChoice } of [
  {
    link: "/files?path=notes.md&node=studio#L3",
    next: "/files?path=notes.md#L3",
    useChoice: useFilesSource,
  },
  {
    link: "/knowledge?base=team&node=studio",
    next: "/knowledge?base=team",
    useChoice: useKnowledgeSource,
  },
  { link: "/tasks/T-1?node=studio", next: "/tasks/T-1", useChoice: useTasksSource },
])
  test(`a machine picked on a page opened from a link replaces the link's: ${link}`, async (context) => {
    const { page, picker } = await openPage(context, link, useChoice);
    assert.equal(page.source, "studio");
    assert.equal(picker.label(), "studio");

    await picker.pick("This machine");
    assert.equal(page.address, next);
    assert.equal(page.source, undefined);
    assert.equal(picker.label(), "This machine");

    // Going back leads to the chat, not to the link's machine again.
    await act(async () => page.navigate(-1));
    assert.equal(page.address, "/chats/run-1");
  });

test("the picker leaves a chat's address alone, which says whose conversation is open", async (context) => {
  const link = "/chats/run-2?node=studio";
  const { page, picker } = await openPage(context, link, useTasksSource);
  assert.equal(picker.label(), "2 machines");
  await picker.pick("This machine");
  assert.equal(picker.label(), "studio");
  assert.equal(page.address, link);
});

test("a link's machine stays the page's choice until a pick or another link", async (context) => {
  const { page, picker } = await openPage(context, "/tasks/T-1?node=studio", useTasksSource);
  await act(async () => page.navigate("/tasks"));
  assert.equal(page.source, "studio");

  await picker.pick("This machine");
  assert.equal(page.source, undefined);

  await act(async () => page.navigate("/tasks/T-2?node=studio"));
  assert.equal(page.source, "studio");
  assert.equal(readTasksSource(), "studio");
});

/** Clicks a link to a task of `source`. Whether an address opens then, and where, is up to the test. */
function clickTaskLink(href: string, source?: string, keys: { metaKey?: boolean } = {}) {
  const click = { button: 0, currentTarget: { href, target: "" }, ...keys };
  setTasksSource.linkHandlers(source).onClick(click as MouseEvent<HTMLAnchorElement>);
}

test("a reference opened in another tab leaves a linked page on its machine", async (context) => {
  const { page, picker } = await openPage(context, "/tasks/T-1?node=studio", useTasksSource);
  await act(async () => clickTaskLink("/tasks/T-9?node=server", "server", { metaKey: true }));
  assert.equal(page.source, "studio");
  assert.equal(picker.label(), "studio");
  await act(async () => page.navigate("/tasks"));
  assert.equal(page.source, "studio");
});

for (const { named, href, shown } of [
  { named: "server", href: "/tasks/T-9?node=server", shown: "server" },
  // It stands in a text of the page's machine, so that one is meant.
  { named: undefined, href: "/tasks/T-9", shown: "studio" },
])
  test(`a click on a reference that names ${named ?? "no machine"} leads a linked page to ${shown}`, async (context) => {
    const { page, picker } = await openPage(context, "/tasks/T-1?node=studio", useTasksSource);
    await act(async () => {
      clickTaskLink(href, named);
      page.navigate(href);
    });
    assert.equal(page.address, href);
    assert.equal(page.source, shown);
    assert.equal(picker.label(), shown);
  });
