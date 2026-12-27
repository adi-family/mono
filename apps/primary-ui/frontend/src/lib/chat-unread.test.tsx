/// <reference types="node" />
import assert from "node:assert/strict";
import { test } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { chatQueryKeys } from "./app-chat-queries";
import { sourcesPreferenceKey } from "./app-chat-sources";
import { AppChatProvider } from "./app-chat-state";
import { ChatUnreadProvider, useChatUnread, type ChatUnreadContextValue } from "./chat-unread";
import type { CustomChatSummary } from "./custom-chats";

const flush = async (ticks = 6) => {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

function makeDomContainer() {
  const attrs = new Map<string, string>();
  const container = {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: null as unknown,
    parentNode: null as unknown,
    childNodes: [] as unknown[],
    style: {},
    setAttribute(name: string, value: string) {
      attrs.set(name, String(value));
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    appendChild(child: unknown) {
      this.childNodes.push(child);
      return child;
    },
    removeChild(child: unknown) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      return child;
    },
    insertBefore(child: unknown) {
      this.childNodes.push(child);
      return child;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const doc = {
    nodeType: 9,
    documentElement: container,
    body: container,
    visibilityState: "visible",
    createElement: () => makeElement(doc),
    createTextNode: (text: string) => ({ nodeType: 3, nodeValue: text, parentNode: null }),
    createComment: (text: string) => ({ nodeType: 8, nodeValue: text, parentNode: null }),
    addEventListener() {},
    removeEventListener() {},
  };
  container.ownerDocument = doc;
  return { container, doc };
}

function makeElement(doc: unknown) {
  return {
    nodeType: 1,
    nodeName: "SPAN",
    tagName: "SPAN",
    ownerDocument: doc,
    parentNode: null as unknown,
    childNodes: [] as unknown[],
    style: {},
    setAttribute() {},
    removeAttribute() {},
    appendChild(child: unknown) {
      this.childNodes.push(child);
      return child;
    },
    removeChild(child: unknown) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      return child;
    },
    insertBefore(child: unknown) {
      this.childNodes.push(child);
      return child;
    },
    addEventListener() {},
    removeEventListener() {},
  };
}

test("markRoomRead recovers after an initial 404 once a node upgrades and reports room unread_count", async () => {
  const storage = new Map<string, string>([
    [sourcesPreferenceKey, JSON.stringify({ local: true, nodes: ["hetzner-nosh"] })],
  ]);
  const { container, doc } = makeDomContainer();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  let remoteUpgraded = false;
  const readCalls: Array<{ url: string; body: unknown }> = [];

  const mockWindow = {
    document: doc,
    HTMLIFrameElement: class {},
    location: { protocol: "https:", host: "app.adi", pathname: "/chats", search: "", hash: "" },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    addEventListener() {},
    removeEventListener() {},
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };

  Object.assign(globalThis, {
    window: mockWindow,
    document: doc,
    localStorage: mockWindow.localStorage,
    WebSocket: undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/fleet/nodes")) {
        return Response.json({ nodes: [{ node: "hetzner-nosh", locked: false }] });
      }
      if (url.endsWith("/user/me/config")) {
        return Response.json({ featured_agents: [], featured_users: [] });
      }
      if (url.includes("/node/hetzner-nosh/") && url.endsWith("/chats/unread")) {
        if (!remoteUpgraded) {
          return Response.json({ ok: false, error: "no such API endpoint" }, { status: 404 });
        }
        return Response.json({
          initialized: true,
          rooms: { "cc-1": 2 },
          conversations: {},
          total: 2,
          server_now: 2000,
        });
      }
      if (url.includes("/node/hetzner-nosh/") && url.endsWith("/chats/read")) {
        readCalls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
        if (!remoteUpgraded) {
          return Response.json({ ok: false, error: "no such API endpoint" }, { status: 404 });
        }
        return Response.json({
          initialized: true,
          rooms: {},
          conversations: {},
          total: 0,
          server_now: 3000,
        });
      }
      if (url.endsWith("/chats/unread")) {
        return Response.json({ ok: false, error: "no such API endpoint" }, { status: 404 });
      }
      return Response.json({ ok: true });
    },
  });

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const holder: { ctx?: ChatUnreadContextValue } = {};
  function Probe({ children }: { children?: ReactNode }) {
    holder.ctx = useChatUnread();
    return children ?? null;
  }

  const root = createRoot(container as unknown as HTMLElement);
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/chats/custom/cc-1?node=hetzner-nosh"]}>
            <AppChatProvider>
              <ChatUnreadProvider>
                <Probe />
              </ChatUnreadProvider>
            </AppChatProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await flush();
    });

    assert.ok(holder.ctx, "context should be mounted");
    // Before upgrade, hetzner-nosh returned 404 and entered backoff; with no summary unread it skips.
    let marked = true;
    await act(async () => {
      marked = await holder.ctx!.markRoomRead("cc-1", "hetzner-nosh", {
        messageId: "m1",
        readAt: 1000,
      });
      await flush();
    });
    assert.equal(marked, false);
    assert.equal(readCalls.length, 0);

    // Now hetzner-nosh upgrades and /custom-chats summary reports unread_count: 2 on cc-1.
    remoteUpgraded = true;
    const summary: CustomChatSummary = {
      id: "cc-1",
      title: "teremec",
      participants: [],
      message_count: 2,
      unread_count: 2,
      running_agents: [],
      hidden: false,
      created_at: 1000,
      updated_at: 2000,
      source: "hetzner-nosh",
    };
    queryClient.setQueryData(chatQueryKeys.customChats("hetzner-nosh"), [summary]);

    await act(async () => {
      marked = await holder.ctx!.markRoomRead("cc-1", "hetzner-nosh", {
        messageId: "m2",
        readAt: 2000,
      });
      await flush();
    });

    assert.equal(marked, true);
    assert.equal(readCalls.length, 1);
    assert.deepEqual(readCalls[0]?.body, { room_id: "cc-1", message_id: "m2", read_at: 2000 });
    assert.equal(holder.ctx!.roomUnread("cc-1", "hetzner-nosh", 2), 0);
    const updatedSummaries = queryClient.getQueryData<CustomChatSummary[]>(
      chatQueryKeys.customChats("hetzner-nosh"),
    );
    assert.equal(updatedSummaries?.[0]?.unread_count, 0);
  } finally {
    await act(async () => {
      root.unmount();
      await flush();
    });
    queryClient.clear();
    Object.assign(globalThis, prev);
  }
});

test("totalUnread ignores unstarred agent conversations under default starred filter", async () => {
  const storage = new Map<string, string>([
    [sourcesPreferenceKey, JSON.stringify({ local: true, nodes: ["hetzner-nosh"] })],
  ]);
  const { container, doc } = makeDomContainer();
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    fetch: globalThis.fetch,
    WebSocket: globalThis.WebSocket,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  const mockWindow = {
    document: doc,
    HTMLIFrameElement: class {},
    location: { protocol: "https:", host: "app.adi", pathname: "/chats", search: "", hash: "" },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    addEventListener() {},
    removeEventListener() {},
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };

  Object.assign(globalThis, {
    window: mockWindow,
    document: doc,
    localStorage: mockWindow.localStorage,
    WebSocket: undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/fleet/nodes")) {
        return Response.json({ nodes: [{ node: "hetzner-nosh", locked: false }] });
      }
      if (url.endsWith("/user/me/config")) {
        return Response.json({
          featured_agents: ["hetzner-nosh:ihor-base"],
          featured_users: [],
          chat_folders: [
            {
              id: "extra",
              name: "Extra",
              include_items: ["agent:hetzner-nosh:folder-agent"],
            },
          ],
        });
      }
      if (url.includes("/node/hetzner-nosh/") && url.endsWith("/chats/unread")) {
        return Response.json({
          initialized: true,
          rooms: { "cc-team": 2 },
          conversations: {
            "tochka-prod-read:1798275158070-0000": 1,
            "ihor-base:1798275158071-0000": 3,
            "folder-agent:1798275158072-0000": 4,
          },
          total: 10,
          server_now: 2000,
        });
      }
      if (url.endsWith("/chats/unread")) {
        return Response.json({
          initialized: true,
          rooms: {},
          conversations: { "unstarred-local:run-1": 5 },
          total: 5,
          server_now: 2000,
        });
      }
      return Response.json({ ok: true });
    },
  });

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const holder: { ctx?: ChatUnreadContextValue } = {};
  function Probe({ children }: { children?: ReactNode }) {
    holder.ctx = useChatUnread();
    return children ?? null;
  }

  const root = createRoot(container as unknown as HTMLElement);
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/chats"]}>
            <AppChatProvider>
              <ChatUnreadProvider>
                <Probe />
              </ChatUnreadProvider>
            </AppChatProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await flush();
    });

    assert.ok(holder.ctx, "context should be mounted");
    // Counts room cc-team (2) + starred ihor-base (3) + folder-included folder-agent (4) = 9,
    // excluding unstarred tochka-prod-read (1) and unstarred-local (5).
    assert.equal(holder.ctx!.totalUnread, 9);
    // Direct lookup still reflects server state when visiting a conversation explicitly.
    assert.equal(
      holder.ctx!.conversationUnread("tochka-prod-read", "1798275158070-0000", "hetzner-nosh"),
      1,
    );
  } finally {
    await act(async () => {
      root.unmount();
      await flush();
    });
    queryClient.clear();
    Object.assign(globalThis, prev);
  }
});

test("ChatUnreadProvider drops unread counts for remote conversations launched by another peer", async () => {
  const prev = {
    window: (globalThis as { window?: unknown }).window,
    document: (globalThis as { document?: unknown }).document,
    localStorage: (globalThis as { localStorage?: unknown }).localStorage,
    fetch: globalThis.fetch,
    WebSocket: (globalThis as { WebSocket?: unknown }).WebSocket,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown })
      .IS_REACT_ACT_ENVIRONMENT,
  };

  const { container, doc } = makeDomContainer();
  const storage = new Map<string, string>([
    [sourcesPreferenceKey, JSON.stringify({ local: false, nodes: ["hetzner-nosh"] })],
  ]);

  const mockWindow = {
    document: doc,
    HTMLIFrameElement: class {},
    location: { protocol: "https:", host: "app.adi", pathname: "/chats", search: "", hash: "" },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    addEventListener() {},
    removeEventListener() {},
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };

  Object.assign(globalThis, {
    window: mockWindow,
    document: doc,
    localStorage: mockWindow.localStorage,
    WebSocket: undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/fleet/nodes")) {
        return Response.json({ nodes: [{ node: "hetzner-nosh", locked: false }] });
      }
      if (url.endsWith("/user/me/config")) {
        return Response.json({
          featured_agents: ["hetzner-nosh:ihor-base", "hetzner-nosh:slava-base"],
          featured_users: [],
          chat_folders: [],
        });
      }
      if (url.includes("/node/hetzner-nosh/") && url.endsWith("/user/profile")) {
        return Response.json({ id: "igors-macbook-pro", username: "ihor", updated_at: 1000 });
      }
      if (url.includes("/node/hetzner-nosh/") && url.endsWith("/chats/unread")) {
        return Response.json({
          initialized: true,
          rooms: {},
          conversations: {
            "ihor-base:run-ihor": 2,
            "slava-base:run-slava": 1,
          },
          total: 3,
          server_now: 2000,
        });
      }
      if (url.endsWith("/chats/unread")) {
        return Response.json({
          initialized: true,
          rooms: {},
          conversations: {},
          total: 0,
          server_now: 2000,
        });
      }
      return Response.json({ ok: true });
    },
  });

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(chatQueryKeys.activeThreads("hetzner-nosh", "all", false, 10), [
    {
      agent: "ihor-base",
      runId: "run-ihor",
      source: "hetzner-nosh",
      title: "My task",
      message: "hi",
      running: false,
      lastActivity: 2000,
      answerable: true,
      interactive: false,
      launchedBy: "human:adi@igors-macbook-pro",
      askingUser: "adi",
    },
    {
      agent: "slava-base",
      runId: "run-slava",
      source: "hetzner-nosh",
      title: "Slava task",
      message: "hi",
      running: false,
      lastActivity: 2100,
      answerable: true,
      interactive: false,
      launchedBy: "human:adi@teremec",
      askingUser: "adi",
    },
  ]);

  const holder: { ctx?: ChatUnreadContextValue } = {};
  function Probe({ children }: { children?: ReactNode }) {
    holder.ctx = useChatUnread();
    return children ?? null;
  }

  const root = createRoot(container as unknown as HTMLElement);
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/chats"]}>
            <AppChatProvider>
              <ChatUnreadProvider>
                <Probe />
              </ChatUnreadProvider>
            </AppChatProvider>
          </MemoryRouter>
        </QueryClientProvider>,
      );
      await flush();
    });

    assert.ok(holder.ctx, "context should be mounted");
    assert.equal(holder.ctx!.agentUnread("slava-base", "hetzner-nosh"), 0);
    assert.equal(holder.ctx!.conversationUnread("slava-base", "run-slava", "hetzner-nosh"), 0);
    assert.equal(holder.ctx!.agentUnread("ihor-base", "hetzner-nosh"), 2);
    assert.equal(holder.ctx!.totalUnread, 2);
  } finally {
    await act(async () => {
      root.unmount();
      await flush();
    });
    queryClient.clear();
    Object.assign(globalThis, prev);
  }
});
