import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, useLocation } from "react-router-dom";

import type { ConversationRef } from "../../lib/app-chat";
import { setExpertMode } from "../../lib/expert-mode";
import { readSettingsSource } from "../../lib/settings-source";
import { ChatHeader, type ChatHeaderProps } from "./ChatHeader";

class FakeNode {
  nodeType = 1;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = {};
  attributes: Record<string, string> = {};
  parentNode?: FakeNode;
  childNodes: FakeNode[] = [];
  constructor(
    readonly ownerDocument: object,
    readonly tagName: string,
    public nodeValue = "",
  ) {}
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  select() {}
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.childNodes.some((child) => child.contains(node));
  }
  querySelector(selector: string): FakeNode | null {
    if (selector.includes("menuitem")) {
      return (
        this.find(
          (node) =>
            node.attributes.role === "menuitem" || node.attributes.role === "menuitemcheckbox",
        ) ?? null
      );
    }
    return null;
  }
  querySelectorAll() {
    return [];
  }
  setAttribute(name: string, value: unknown) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  append(child: FakeNode) {
    this.insertBefore(child);
  }
  appendChild(child: FakeNode) {
    this.insertBefore(child);
  }
  insertBefore(child: FakeNode, next?: FakeNode) {
    child.remove();
    child.parentNode = this;
    this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, child);
  }
  removeChild(child: FakeNode) {
    this.childNodes.splice(this.childNodes.indexOf(child), 1);
    child.parentNode = undefined;
  }
  remove() {
    this.parentNode?.removeChild(this);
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
}

function withMockStorage(run: () => void) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
  (globalThis as { window?: unknown }).window = {
    localStorage: storage,
    matchMedia: () => ({ matches: false }),
  };
  try {
    run();
  } finally {
    if (prevWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
}

async function withMountedHeader(
  overrides: Partial<ChatHeaderProps>,
  run: (helpers: {
    body: FakeNode;
    clickLabel: (label: string) => Promise<void>;
    findLabel: (label: string) => FakeNode | undefined;
    findSlot: (slot: string) => FakeNode | undefined;
    currentPath: () => string;
  }) => Promise<void>,
) {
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
  const map = new Map<string, string>();
  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document,
    window: {
      HTMLIFrameElement: class {},
      localStorage: {
        getItem: (key: string) => map.get(key) ?? null,
        setItem: (key: string, value: string) => void map.set(key, value),
        removeItem: (key: string) => void map.delete(key),
      },
      matchMedia: () => ({ matches: false }),
      addEventListener() {},
      removeEventListener() {},
      setTimeout,
      clearTimeout,
    },
    HTMLElement: FakeNode,
    Node: FakeNode,
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  const container = new FakeNode(document, "div");
  body.append(container);
  const root = createRoot(container as unknown as Element);

  const active: ConversationRef | null =
    "active" in overrides
      ? (overrides.active ?? null)
      : { agent: "adi-agent", runId: "run-42", source: "studio" };
  const props: ChatHeaderProps = {
    selectionKey: "test-selection",
    title: "Deploy check",
    active,
    selected: undefined,
    activeAgent: undefined,
    starred: false,
    running: false,
    isStopping: false,
    onRename: async () => {},
    onStar: async () => {},
    onStop: () => {},
    onOpenTools: () => {},
    ...overrides,
  };

  let latestPath = "";
  function LocationProbe() {
    const location = useLocation();
    latestPath = `${location.pathname}${location.search}`;
    return null;
  }

  try {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={["/chats/run-42"]}>
          <LocationProbe />
          <ChatHeader {...props} />
        </MemoryRouter>,
      );
    });
    const findLabel = (label: string) =>
      body.find((node) => node.attributes["aria-label"] === label);
    const findSlot = (slot: string) => body.find((node) => node.attributes["data-slot"] === slot);
    const clickLabel = async (label: string) => {
      const node = findLabel(label);
      assert.ok(node, `expected element with aria-label="${label}"`);
      const [, reactProps] = Object.entries(node).find(([key]) => key.startsWith("__reactProps$"))!;
      await act(async () => {
        reactProps.onClick({ preventDefault() {}, stopPropagation() {} });
      });
    };
    await run({ body, clickLabel, findLabel, findSlot, currentPath: () => latestPath });
  } finally {
    await act(async () => root.unmount());
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function renderHeader(overrides: Partial<ChatHeaderProps> = {}) {
  const active: ConversationRef | null =
    "active" in overrides
      ? (overrides.active ?? null)
      : { agent: "adi-agent", runId: "run-42", source: "studio" };
  const props: ChatHeaderProps = {
    selectionKey: "test-selection",
    title: "Deploy check",
    active,
    selected: undefined,
    activeAgent: undefined,
    starred: false,
    running: false,
    isStopping: false,
    onRename: async () => {},
    onStar: async () => {},
    onStop: () => {},
    onOpenTools: () => {},
    ...overrides,
  };

  return renderToStaticMarkup(
    <MemoryRouter>
      <ChatHeader {...props} />
    </MemoryRouter>,
  );
}

describe("ChatHeader expert mode gating", () => {
  it("hides Conversation tools when expert mode is off", () => {
    withMockStorage(() => {
      const html = renderHeader();
      assert.ok(!html.includes('data-slot="chat-open-tools"'));
      assert.ok(!html.includes('data-slot="chat-open-trace"'));
    });
  });

  it("shows Conversation tools (and no standalone Execution Timeline button) when expert mode is enabled", () => {
    withMockStorage(() => {
      setExpertMode(true);
      const html = renderHeader();
      assert.ok(html.includes('data-slot="chat-open-tools"'));
      assert.ok(
        html.includes(
          'aria-label="Conversation tools (goals, review, tokens, prompt, timeline, terminal)"',
        ),
      );
      assert.ok(!html.includes('data-slot="chat-open-trace"'));
    });
  });

  it("keeps Conversation tools hidden without an active run or handler, even in expert mode", () => {
    withMockStorage(() => {
      setExpertMode(true);
      assert.ok(!renderHeader({ active: null }).includes('data-slot="chat-open-tools"'));
      assert.ok(!renderHeader({ onOpenTools: undefined }).includes('data-slot="chat-open-tools"'));
    });
  });

  it("moves Pin, Copy, Rename, and notifications into the Chat options menu", () => {
    withMockStorage(() => {
      const activeHtml = renderHeader({ starred: false });
      assert.ok(activeHtml.includes('data-slot="chat-options-trigger"'));
      assert.ok(activeHtml.includes('aria-label="Chat options"'));
      assert.ok(!activeHtml.includes('aria-label="Pin chat"'));
      assert.ok(!activeHtml.includes('aria-label="Copy chat reference"'));
      assert.ok(!activeHtml.includes('aria-label="Rename chat"'));
      assert.ok(!activeHtml.includes('data-slot="chat-notify-bell"'));

      const newThreadHtml = renderHeader({ active: null });
      assert.ok(!newThreadHtml.includes('data-slot="chat-options-trigger"'));
    });
  });

  it("opens Chat options with Pin/Unpin, Copy chat reference, Rename chat, and Agent settings actions", async () => {
    const starredCalls: Array<[ConversationRef, boolean]> = [];
    await withMountedHeader(
      {
        starred: false,
        onStar: async (conv, next) => {
          starredCalls.push([conv, next]);
        },
      },
      async ({ clickLabel, findLabel, findSlot, currentPath }) => {
        assert.equal(findSlot("chat-options-menu"), undefined);
        await clickLabel("Chat options");
        assert.ok(findSlot("chat-options-menu"));
        assert.ok(findLabel("Copy chat reference"));
        assert.ok(findLabel("Pin chat"));
        assert.ok(findLabel("Rename chat"));
        assert.ok(findLabel("Agent settings"));
        assert.equal(findLabel("Star chat"), undefined);

        await clickLabel("Pin chat");
        assert.equal(starredCalls.length, 1);
        assert.equal(starredCalls[0]?.[1], true);
        assert.equal(findSlot("chat-options-menu"), undefined);

        await clickLabel("Chat options");
        await clickLabel("Rename chat");
        assert.ok(findSlot("chat-rename"));

        await clickLabel("Chat options");
        await clickLabel("Agent settings");
        assert.equal(currentPath(), "/settings/agents?agent=adi-agent");
        assert.equal(readSettingsSource(), "studio");
      },
    );

    await withMountedHeader({ starred: true }, async ({ clickLabel, findLabel }) => {
      await clickLabel("Chat options");
      assert.ok(findLabel("Unpin chat"));
      assert.equal(findLabel("Unstar chat"), undefined);
    });
  });

  it("does not render call, refresh, or open-in-ADI controls in agent chats", () => {
    withMockStorage(() => {
      for (const enabled of [false, true]) {
        setExpertMode(enabled);
        const html = renderHeader();
        assert.ok(!html.includes('aria-label="Start call"'));
        assert.ok(!html.includes('aria-label="Refresh chat"'));
        assert.ok(!html.includes('aria-label="Open in ADI"'));
      }
    });
  });
});
