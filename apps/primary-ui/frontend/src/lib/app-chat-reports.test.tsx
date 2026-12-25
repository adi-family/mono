/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { environmentManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, isValidElement, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { SidebarEmptyState } from "../components/chat-sidebar/SidebarEmptyState";
import { Home } from "../pages/Home";
import type { AgentPeek } from "./app-chat";
import { useChatList } from "./app-chat-list";
import { useChatSelection } from "./app-chat-selection";
import { sourcesPreferenceKey } from "./app-chat-sources";
import { AppChatProvider } from "./app-chat-state";
import { useChatThread } from "./app-chat-thread";

const tasks = async (count: number) => {
  for (let task = 0; task < count; task++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const conversation = "/agents/run/peek";
const fleet = "/fleet/nodes";
const homeApps = "/dashboards";
const homeFleet = "/fleet/dashboards";
const list = "/agents/runs/all";
const agents = "/agents";

const openChat = "/chats/run-1?agent=designer";
const newChat = "/chats?agent=designer";

const failureOf = (path: string) => `error: ${path} is down`;
const responding = "info: Responding again.";
const refusal = (path: string) =>
  Response.json({ ok: false, error: `${path} is down` }, { status: 502 });

/** The strings in what a component returned, without those of the components in it. */
function textOf(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return typeof node === "string" ? node : "";
}

/**
 * Opens a chat, and Home next to it, in a browser that has nothing saved and has the machine `studio`
 * selected as well as its own. Both machines are without chats, and refuse the paths in `failing`.
 * `window` and the container hold the few fields that the pages and React read to run components
 * that draw nothing.
 */
async function openPages(
  context: TestContext,
  failing: readonly string[],
  address = openChat,
  answer?: (path: string, machine?: string) => Promise<Response | undefined>,
) {
  const server = {
    failing,
    /** Answers a path of a machine itself, if it returns something. */
    answer,
  };
  const page = {} as {
    selection: ReturnType<typeof useChatSelection>;
    list: ReturnType<typeof useChatList>;
    thread: ReturnType<typeof useChatThread>;
    showHome: (shown: boolean) => void;
  };
  /** What the sidebar says for want of chats, render by render. */
  const sidebar: string[] = [];
  /** How many chats it has, likewise. */
  const rows: number[] = [];
  /** What was filed in the event log, by the part of the app and the machine it is about. */
  const reports: Record<string, string[]> = {};
  const polls = new Set<{ run: () => void }>();
  const cache = new QueryClient();
  const items = new Map([
    [sourcesPreferenceKey, JSON.stringify({ local: true, nodes: ["studio"] })],
  ]);

  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    document: {},
    window: {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: true }),
      HTMLIFrameElement: class {},
      localStorage: {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
        removeItem: (key: string) => void items.delete(key),
      },
    },
    // Polls come due in `poll` only.
    setInterval: (run: () => void) => {
      const timer = { run };
      polls.add(timer);
      return timer;
    },
    clearInterval: (timer: { run: () => void }) => polls.delete(timer),
    fetch: async (url: string, init?: RequestInit) => {
      const [, machine, path] = /^\/api\/app(?:\/node\/(studio)\/api)?([^?]*)/.exec(url)!;
      if (path === "/diagnostics/report") {
        const { area, level, message, context: about } = JSON.parse(String(init?.body));
        (reports[[area, about.machine].filter(Boolean).join(" ")] ??= []).push(
          `${level}: ${message}`,
        );
      }
      // Longer than the page needs to show that a read is out, as it is with a real server.
      await tasks(3);
      if (server.failing.includes(path!)) return refusal(path!);
      return (
        (await server.answer?.(path!, machine)) ??
        Response.json({ name: "designer", nodes: [], agents: [], dashboards: [] })
      );
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  // React Query was imported before there was a `window`, and on a server it never polls.
  const wasServer = environmentManager.isServer();
  environmentManager.setIsServer(() => false);

  /** Does all that Home does, except draw it. */
  function HomePage() {
    Home();
    return null;
  }
  function Page() {
    const [homeShown, showHome] = useState(true);
    page.selection = useChatSelection();
    page.list = useChatList();
    page.thread = useChatThread();
    page.showHome = showHome;
    const { isLoading, indexFailing, conversations } = page.list;
    rows.push(conversations.length);
    sidebar.push(
      textOf(
        SidebarEmptyState({
          isLoading,
          indexFailing,
          conversationCount: conversations.length,
          hasQuery: false,
          filter: page.selection.filter,
          group: page.selection.group,
          onOpenFindAgent() {},
          onChangeFilter() {},
        }),
      ),
    );
    return homeShown && <HomePage />;
  }
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    addEventListener() {},
    ownerDocument: { nodeType: 9, addEventListener() {} },
  } as unknown as Element);
  context.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    environmentManager.setIsServer(() => wasServer);
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  /** Does `step`, and waits until all that it made the pages read is drawn. */
  async function settled(step: () => unknown) {
    let running: Promise<unknown> | undefined;
    // Not awaited in here, because React would then draw nothing until the whole step is over.
    await act(async () => {
      running = Promise.resolve(step()).finally(() => (running = undefined));
    });
    let waiting: boolean;
    do {
      waiting = running !== undefined || cache.isFetching() > 0;
      await act(() => tasks(1));
    } while (waiting);
  }
  /** Every poll of the pages comes due at once, `times` times. */
  async function poll(times = 1) {
    for (let n = 0; n < times; n++) await settled(() => [...polls].forEach(({ run }) => run()));
  }
  await settled(() =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter initialEntries={[address]}>
          <AppChatProvider>
            <Page />
          </AppChatProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  return { page, server, reports, sidebar, rows, cache, settled, poll };
}

test("a read that never had an answer is one error until it has one, then one recovery", async (context) => {
  const { poll, reports, server } = await openPages(context, [
    conversation,
    fleet,
    homeApps,
    homeFleet,
  ]);
  await poll(10);
  const failures = {
    Chat: [failureOf(conversation)],
    Fleet: [failureOf(fleet)],
    Apps: [failureOf(homeApps)],
    "Apps fleet": [failureOf(homeFleet)],
  };
  assert.deepEqual(reports, failures);

  server.failing = [];
  await poll(10);
  assert.deepEqual(
    reports,
    Object.fromEntries(
      Object.entries(failures).map(([about, failure]) => [about, [...failure, responding]]),
    ),
  );
});

test("a conversation is one error per outage, whatever else is opened meanwhile", async (context) => {
  const { page, poll, reports, server, settled } = await openPages(context, []);
  server.failing = [conversation];
  await poll(2);
  assert.deepEqual(reports, { Chat: [failureOf(conversation)] });

  // The page that is on the screen stands in for the longer one until that fails, on every poll.
  await settled(() => page.thread.loadEarlier());
  await poll(3);
  assert.deepEqual(reports.Chat.slice(1), []);

  const open = (runId: string) =>
    settled(() => page.selection.openConversation({ agent: "designer", runId }));
  await open("run-2");
  await poll(3);
  assert.deepEqual(reports.Chat.slice(1), [failureOf(conversation)], "this is another one");
  await open("run-1");
  await poll(3);
  assert.deepEqual(reports.Chat.slice(2), []);

  server.failing = [];
  await poll(3);
  assert.deepEqual(reports.Chat.slice(2), [responding]);
});

test("a cancelled wait does not pass for an answer from a conversation that is failing", async (context) => {
  const { page, poll, reports, server, settled } = await openPages(context, []);
  server.answer = async (path) => {
    const awaits = [{ id: "wait-1", kind: "timer" }];
    return path === conversation ? Response.json({ name: "designer", awaits }) : undefined;
  };
  const awaits = () => (page.thread.snapshot as AgentPeek).awaits.map((item) => item.id);
  await poll();
  assert.deepEqual(awaits(), ["wait-1"]);
  server.failing = [conversation];
  await poll();

  await settled(() => page.thread.cancelWaiting("wait-1"));
  assert.deepEqual(awaits(), []);
  await poll();
  assert.deepEqual(reports, { Chat: [failureOf(conversation)] });
});

test("Home is one error per outage, also if it is left and opened again meanwhile", async (context) => {
  const { page, poll, reports, server, settled } = await openPages(context, [homeApps]);
  await settled(() => page.showHome(false));
  await settled(() => page.showHome(true));
  await poll(3);
  assert.deepEqual(reports, { Apps: [failureOf(homeApps)] });

  // While this machine is not selected, Home does not list its apps, and does not report on them.
  await settled(() => page.selection.toggleSource());
  server.failing = [];
  await poll();
  assert.deepEqual(reports.Apps.slice(1), []);
  await settled(() => page.selection.toggleSource());
  assert.deepEqual(reports.Apps.slice(1), [responding]);
});

const loading = "Loading conversations…";
const unavailable = "Conversations are unavailable.Open event log";
const noneStarred = "No agents starred yet, find an agent.Change filter";

for (const address of [newChat, openChat])
  for (const failing of [[list, agents], [list], [agents]])
    test(`the empty sidebar of ${address} says one thing while ${failing.join(" and ")} never answered`, async (context) => {
      const { poll, server, sidebar } = await openPages(context, failing, address);
      assert.equal(sidebar[0], loading);
      assert.equal(sidebar.at(-1), unavailable);
      sidebar.length = 0;
      await poll(10);
      assert.deepEqual([...new Set(sidebar)], [unavailable]);

      server.failing = [];
      await poll();
      assert.equal(sidebar.at(-1), noneStarred);
    });

test("the empty sidebar says one thing for a filter that was opened in an outage", async (context) => {
  const { page, poll, server, settled, sidebar } = await openPages(context, [], newChat);
  assert.equal(sidebar.at(-1), noneStarred);
  server.failing = [list];
  await settled(() => page.selection.setFilter("mine"));
  sidebar.length = 0;
  await poll(10);
  assert.deepEqual([...new Set(sidebar)], [unavailable]);
});

test("the empty sidebar says that it is loading until every machine was asked", async (context) => {
  const { page, reports, server, settled, sidebar } = await openPages(context, [], newChat);
  let meanwhile: string | undefined;
  server.answer = async (path, machine) => {
    if (path !== list) return undefined;
    if (machine) return refusal(path);
    // The failure of the other machine is filed once it is drawn.
    while (!reports["Chats studio"]) await tasks(1);
    // The active chats are read here too, so only the first of the two is sure to have no answer.
    meanwhile ??= sidebar.at(-1);
    return undefined;
  };
  await settled(() => page.selection.setFilter("mine"));
  assert.equal(meanwhile, loading);
  assert.equal(sidebar.at(-1), unavailable);
});

/** The newest 100 of 180 chats, all of one agent. */
const chatsOf = (agent: string) => ({
  agents: [
    {
      name: agent,
      runs: Array.from({ length: 100 }, (_, n) => ({
        run_id: `run-${n}`,
        title: `Chat ${n}`,
        last_activity: 1_000 - n,
      })),
    },
  ],
  total: 180,
});

/** Opens "All sessions" of two machines with the chats of `agent`. Their agent `designer` is starred. */
async function openAllSessions(context: TestContext, agent: string) {
  const answers: Record<string, object> = {
    "/user/me/config": { featured_agents: ["designer", "studio:designer"] },
    [agents]: { agents: [{ name: "designer" }, { name: "writer" }] },
    [list]: chatsOf(agent),
  };
  const pages = await openPages(
    context,
    [],
    newChat,
    async (path) => answers[path] && Response.json(answers[path]),
  );
  const { page, rows, settled, sidebar } = pages;
  // In this order, or "Only starred" is read by machine as well, and has an answer of its own.
  await settled(() => page.selection.setFilter("all"));
  await settled(() => page.selection.setGroup("machine"));
  assert.equal(rows.at(-1), 200);
  rows.length = sidebar.length = 0;
  return { ...pages, answers };
}

const changes: [string, (page: Awaited<ReturnType<typeof openPages>>["page"]) => void][] = [
  ["after Load more", ({ list }) => list.loadMore()],
  ["under Only starred", ({ selection }) => selection.setFilter("starred")],
];
for (const [when, change] of changes)
  test(`the chats stay ${when} while their machines are failing, and that is one error`, async (context) => {
    const { cache, page, poll, reports, rows, server, settled } = await openAllSessions(
      context,
      "designer",
    );
    server.failing = [list];
    await settled(() => change(page));
    await poll(3);
    // React Query does this to the answer that they are from, five minutes after it left the page.
    cache.removeQueries({ type: "inactive" });
    await poll(3);
    assert.deepEqual([...new Set(rows)], [200]);
    await settled(() => page.list.hideChat({ agent: "designer", runId: "run-0" }));
    await poll(3);
    assert.equal(rows.at(-1), 199, "the machine has hidden it, although it does not list the rest");
    const failure = [failureOf(list)];
    assert.deepEqual(reports, { Chats: failure, "Chats studio": failure });

    server.failing = [];
    await poll(3);
    const recovered = [...failure, responding];
    assert.deepEqual(reports, { Chats: recovered, "Chats studio": recovered });
  });

test("the sidebar is loading until it knows whether Only starred has chats", async (context) => {
  const { answers, page, rows, settled, sidebar } = await openAllSessions(context, "writer");
  answers[list] = chatsOf("designer");
  await settled(() => page.selection.setFilter("starred"));
  assert.deepEqual([...new Set(sidebar.filter((_, render) => rows[render] === 0))], [loading]);
  assert.equal(rows.at(-1), 200);
});
