/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { environmentManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";

import { ConversationRow } from "../components/chat-sidebar/ConversationRow";
import { ConversationSectionItem } from "../components/chat-sidebar/ConversationSectionItem";
import { KnowledgeNoteActivityFeed } from "../components/knowledge/KnowledgeNoteActivityFeed";
import { ResourceBlock } from "../components/ResourceBlock";
import { AppContext } from "../pages/AppContext";
import { EmbedMessanger } from "../pages/EmbedMessanger";
import { IS_PRIMARY_APP } from "./app-api";
import { getConversationIndex, getUserConfig } from "./app-chat";
import { useChatList } from "./app-chat-list";
import { useChatSelection } from "./app-chat-selection";
import { conversationSections, type ConversationSection } from "./app-chat-sidebar";
import {
  filterPreferenceKey,
  groupPreferenceKey,
  type ChatFilter,
  type ChatGroup,
} from "./app-chat-sources";
import { AppChatProvider } from "./app-chat-state";
import { conversationsIndexToWire } from "./graphql-chat";
import { liveWatchKey, type LiveWatch } from "./live-ws";

/** The showcase has REST only, so there is nothing to choose: run with VITE_APP_API_BASE=/api. */
const primaryTest = IS_PRIMARY_APP ? test : test.skip;

/** 90 chats of each of two agents by turns, newest first. */
const chats = Array.from({ length: 180 }, (_, n) => ({
  agent: n % 2 ? "writer" : "planner",
  run_id: `run-${n}`,
  title: `Chat ${n}`,
  last_activity: 10_000 - n,
}));
const agentNames = ["planner", "writer"];
const projects = [
  { id: "site", name: "Website", agents: ["planner"] },
  { id: "api", name: "Backend", agents: ["writer"] },
];

const tasks = async (count: number) => {
  for (let task = 0; task < count; task++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A read as the tests name it: a GraphQL operation with its variables, or an address. */
function nameOf(method: string, path: string, body?: string): string {
  if (!path.endsWith("/graphql")) return `${method} ${path}`;
  const { query, variables } = JSON.parse(body ?? "{}");
  return `${/^\s*(?:query|mutation) (\w+)/m.exec(query)?.[1]} ${JSON.stringify(variables ?? {})}`;
}
const readsList = (name: string) => /^Conversations |\/agents\/runs\/all\?/.test(name);

/**
 * Answers a read as a machine with `chats` does: GraphQL cuts each agent's, REST all of them or each
 * project's. A list over GraphQL has the ids of the projects, over REST their names, in that order.
 */
function answerOf(name: string, starred: string[]): object {
  const [, operation, json] = /^(\w+) (\{.*)/.exec(name) ?? [];
  const variables = JSON.parse(json ?? "{}");
  const conversations = (agent: string) => {
    const own = chats.filter((chat) => chat.agent === agent);
    const items = own.slice(0, variables.chatLimit).map((chat) => ({
      id: chat.run_id,
      title: chat.title,
      lastActivity: chat.last_activity,
    }));
    return { total: own.length, items };
  };
  if (operation) {
    const known = (variables.agents ?? agentNames).filter((name: string) =>
      agentNames.includes(name),
    );
    const agents = known.map((name: string) => ({
      name,
      project: projects.find((project) => project.agents.includes(name))!.id,
      conversations: conversations(name),
    }));
    return { data: { agents, activeThreads: [], projects } };
  }
  const params = new URLSearchParams(name.split("?")[1]);
  const byProject = params.get("group") === "project";
  const newest = chats.slice(0, Number(params.get("limit")));
  const agents = agentNames.map((agent) => {
    // Each project here has one agent.
    const runs = newest.filter((chat) => chat.agent === agent);
    return {
      name: agent,
      runs: byProject ? runs.slice(0, Number(params.get("group_limit"))) : runs,
    };
  });
  const groups = projects.map(({ id, name, agents }) => ({
    project: id,
    label: name,
    agents,
    total: chats.filter((chat) => agents.includes(chat.agent)).length,
  }));
  groups.sort((a, b) => (a.label < b.label ? -1 : 1));
  return {
    agents,
    total: chats.length,
    ...(byProject ? { groups } : {}),
    nodes: [],
    featured_agents: starred,
  };
}

/** Puts `globals` in place for one test. */
function replaceGlobals(context: TestContext, globals: Record<string, unknown>) {
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);
  context.after(() => {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
}

/** Records the lists that are read, and answers everything but the operation `refused`. */
function serve(context: TestContext, starred: string[] = [], refused = "") {
  const asked: string[] = [];
  replaceGlobals(context, {
    fetch: async (url: string, init?: RequestInit) => {
      const name = nameOf(init?.method ?? "GET", url, String(init?.body));
      if (readsList(name)) asked.push(name);
      // Longer than a page needs to show that a read is out, as it is with a real server.
      await tasks(3);
      if (refused && name.startsWith(`${refused} `))
        return Response.json({ data: null, errors: [{ message: "forbidden" }] });
      return Response.json(answerOf(name, starred));
    },
  });
  return asked;
}

const newestOf = (limit: number) => `GET /api/agents/runs/all?hidden=false&limit=${limit}`;
const ofAgents = (agents: string[], chatLimit: number) =>
  `Conversations ${JSON.stringify({ agents, hidden: false, chatLimit })}`;

primaryTest("the newest chats are read across agents unless some are named", async (context) => {
  const asked = serve(context);
  const index = await getConversationIndex(undefined, undefined, { limit: 80 });
  assert.deepEqual(asked, [newestOf(80)]);
  assert.deepEqual(
    index.conversations.map((chat) => chat.runId),
    chats.slice(0, 80).map((chat) => chat.run_id),
  );
  assert.equal(index.total, 180);

  await getConversationIndex(undefined, undefined, { agents: ["writer"], limit: 80 });
  assert.deepEqual(asked.slice(1), [ofAgents(["writer"], 80)]);
});

/** Draws a page once and reads what it asks for under `queryKey`, as it does when it is opened. */
async function openedPage(cache: QueryClient, page: ReactElement, address: string, key: string) {
  renderToStaticMarkup(
    <QueryClientProvider client={cache}>
      <MemoryRouter initialEntries={[address]}>{page}</MemoryRouter>
    </QueryClientProvider>,
  );
  const query = cache.getQueryCache().find({ queryKey: [key], exact: false });
  assert.ok(query, `the page has a query ${key}`);
  await query.fetch();
  return query;
}

const note = { base: "global/notes", id: "n-1", created_at: 1, updated_at: 1 };
const apps = (
  <Routes>
    <Route path="/apps/:appId" element={<AppContext />} />
  </Routes>
);

for (const [what, page, address, key, expected] of [
  [
    "a messenger for named agents",
    <EmbedMessanger />,
    "/embed/messenger?agents=writer,planner",
    "embed-conversations",
    ofAgents(["writer", "planner"], 80),
  ],
  [
    "a messenger that has another agent's chat open",
    <EmbedMessanger />,
    "/embed/messenger?agents=writer&activeAgent=planner&run=run-0",
    "embed-conversations",
    ofAgents(["writer", "planner"], 80),
  ],
  [
    "a messenger for any agent",
    <EmbedMessanger />,
    "/embed/messenger",
    "embed-conversations",
    newestOf(80),
  ],
  [
    "a chat card",
    <ResourceBlock adiRef={{ kind: "chat", agent: "writer", runId: "run-1" }} />,
    "/",
    "resource-block-conversations",
    ofAgents(["writer"], 150),
  ],
  [
    "a chat card without an agent",
    <ResourceBlock adiRef={{ kind: "chat", runId: "run-1" }} />,
    "/",
    "resource-block-conversations",
    newestOf(5_000),
  ],
  [
    "the feed of a note",
    <KnowledgeNoteActivityFeed
      note={note as never}
      noteBase={null}
      noteRef={{ kind: "knowledge", base: note.base, noteId: note.id }}
    />,
    "/",
    "knowledge-note-conversations",
    newestOf(5_000),
  ],
  ["the page of an app", apps, "/apps/site", "app-context-conversations", newestOf(5_000)],
] as const) {
  primaryTest(`${what} asks for the chats it may have to show`, async (context) => {
    const asked = serve(context);
    const cache = new QueryClient();
    await openedPage(cache, page, address, key);
    assert.deepEqual(asked, [expected]);
  });
}

/** All the elements in what a component returned. */
function elementsIn(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elementsIn);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elementsIn(node.props.children as ReactNode)];
}

/** The browser of someone who looks at the list with this filter and grouping. */
function browserWith(filter: ChatFilter, group: ChatGroup): Storage {
  const items = new Map([
    [filterPreferenceKey, JSON.stringify(filter)],
    [groupPreferenceKey, JSON.stringify(group)],
  ]);
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

/** A browser with `localStorage`. It has no document, so what it shows must draw nothing. */
function openBrowser(context: TestContext, localStorage: Storage) {
  replaceGlobals(context, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: true }),
      HTMLIFrameElement: class {},
      location: { protocol: "http:", host: "app.adi" },
      localStorage,
    },
    WebSocket: FakeWebSocket,
    // No poll comes due while a test runs.
    setInterval: () => 0,
    clearInterval() {},
  });
  const wasServer = environmentManager.isServer();
  environmentManager.setIsServer(() => false);
  const cache = new QueryClient();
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
  });

  /** Does `step`, and waits until everything it made the page read is drawn. */
  async function settled(step: () => unknown) {
    await act(async () => void step());
    let waiting: boolean;
    do {
      waiting = cache.isFetching() > 0;
      await act(() => tasks(1));
    } while (waiting || cache.isFetching() > 0);
  }
  const show = (page: ReactNode, address = "/") =>
    settled(() =>
      root.render(
        <QueryClientProvider client={cache}>
          <MemoryRouter initialEntries={[address]}>{page}</MemoryRouter>
        </QueryClientProvider>,
      ),
    );
  return { settled, show };
}

/** Opens a chat page in a browser that knows which agents are starred. */
async function openChats(
  context: TestContext,
  localStorage = browserWith("all", "machine"),
  starred: string[] = [],
  address = "/chats",
  refused = "",
) {
  const page = {} as {
    selection: ReturnType<typeof useChatSelection>;
    list: ReturnType<typeof useChatList>;
    /** What the sidebar has for the last group. */
    section: ReturnType<typeof elementsIn>;
  };
  /** Render by render: the agent of the open chat, how many chats are listed, and their headings. */
  const agents: string[] = [];
  const lengths: number[] = [];
  const headings: string[] = [];
  const asked = serve(context, starred, refused);
  const { settled, show } = openBrowser(context, localStorage);

  // Nothing here can be drawn, so the section is called for what it would draw.
  function Section({ section }: { section: ConversationSection }) {
    page.section = elementsIn(
      ConversationSectionItem.type({
        section,
        sectionKey: section.key,
        group: page.selection.group,
        hasQuery: false,
        isSelectedAgent: false,
        activeHref: null,
        isDragging: false,
        dragHeight: undefined,
        canDragAgent: false,
        sourceCount: 1,
        now: 0,
        actionsRef: { current: { loadMore: page.list.loadMore } } as never,
      }),
    );
    return null;
  }
  function Page() {
    page.selection = useChatSelection();
    page.list = useChatList();
    const { conversations, sourceStates } = page.list;
    agents.push(page.selection.agent);
    lengths.push(conversations.length);
    const sections = conversationSections(conversations, sourceStates, page.selection.group, "");
    headings.push(sections.map((section) => section.label).join(" | "));
    return sections.map((section) => <Section key={section.key} section={section} />);
  }
  await getUserConfig();
  await show(
    <AppChatProvider>
      <Page />
    </AppChatProvider>,
    address,
  );
  return { page, asked, agents, lengths, headings, settled };
}

class FakeWebSocket {
  static last: FakeWebSocket;
  readyState = 0;
  /** The reads that the page follows. */
  watches: LiveWatch[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor() {
    FakeWebSocket.last = this;
  }
  send(data: string) {
    this.watches = JSON.parse(data).sub;
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  /** Tells the page what `watch` reads now. */
  push(watch: LiveWatch, data: object) {
    this.onmessage?.({ data: JSON.stringify({ key: liveWatchKey(watch), status: 200, data }) });
  }
}

primaryTest("the list follows the address that it reads", async (context) => {
  const { page, settled } = await openChats(context);
  const socket = FakeWebSocket.last;
  await settled(() => socket.open());
  const listed = ({ method, path, body }: LiveWatch) => nameOf(method, path, body);
  const watches = socket.watches.filter((watch) => readsList(listed(watch)));
  assert.deepEqual(watches.map(listed), [newestOf(100)]);

  const runs = [{ run_id: "run-new", title: "Just started", last_activity: 20_000 }];
  const data = { agents: [{ name: "writer", runs }], total: 181 };
  await settled(() => socket.push(watches[0]!, data));
  assert.deepEqual(
    page.list.conversations.map((chat) => chat.title),
    ["Just started"],
  );
  assert.equal(page.list.sourceStates[0]!.total, 181);
});

primaryTest("each Load more shows more chats, also when it has to read them", async (context) => {
  const { page, asked, settled } = await openChats(context);
  const shown = () => page.section.filter((element) => element.type === ConversationRow).length;
  const loadMore = () =>
    page.section.find((element) => element.props["data-slot"] === "app-conversation-group-more")!
      .props.onClick as () => void;
  for (let expected = 5; expected <= 100; expected += 5) {
    assert.equal(shown(), expected);
    await settled(loadMore());
  }
  assert.equal(shown(), 105);
  assert.equal(asked.at(-1), newestOf(200));
});

primaryTest("no older chats are offered if none of their agents is starred", async (context) => {
  const { page, settled } = await openChats(context);
  const older = () =>
    Math.max(0, page.list.sourceStates[0]!.total - page.list.sourceStates[0]!.loaded);
  assert.equal(older(), 80);
  await settled(() => page.selection.setFilter("starred"));
  assert.deepEqual(page.list.conversations, []);
  assert.equal(older(), 0);
});

const newestByProject = `${newestOf(100)}&group=project&group_limit=3`;

primaryTest("only the starred filter leaves out the other agents", async (context) => {
  const browser = browserWith("all", "project");
  const { page, asked, lengths, settled } = await openChats(context, browser, ["writer"]);
  const listed = () => new Set(page.list.conversations.map((chat) => chat.agent));
  assert.deepEqual(asked, [newestByProject]);
  assert.deepEqual(listed(), new Set(agentNames));

  lengths.length = 0;
  await settled(() => page.selection.setFilter("starred"));
  assert.equal(asked.at(-1), ofAgents(["writer"], 3));
  assert.deepEqual(listed(), new Set(["writer"]));
  await settled(() => page.selection.setFilter("all"));
  assert.deepEqual(listed(), new Set(agentNames));
  assert.ok(Math.min(...lengths) > 0, "the list never empties on the way");

  await settled(() => page.selection.setFilter("mine"));
  assert.equal(asked.at(-1), `${newestOf(100)}&filter=mine&group=project&group_limit=3`);
});

test("the projects of a GraphQL answer have the headings that the REST route gives them", () => {
  const agents = [
    ["helper", null],
    ["drafter", " "],
    ["planner", "site"],
    ["mover", "old-site"],
    ["writer", "api"],
  ].map(([name, project]) => ({ name, project, conversations: { total: 1, items: [] } }));
  const { groups } = conversationsIndexToWire(agents as never, "project", projects);
  assert.deepEqual(
    (groups as { label: string; agents: string[] }[]).map(({ label, agents }) => [label, agents]),
    [
      ["Backend", ["writer"]],
      ["old-site", ["mover"]],
      ["Website", ["planner"]],
      ["No project", ["helper", "drafter"]],
    ],
  );
});

/** The two projects by their names, and in the order that the machine gives them. */
const byName = "Backend | Website";

for (const [what, refused] of [
  ["", ""],
  [" if the machine refuses to list them", "Projects"],
] as const)
  primaryTest(`projects keep their headings under another filter${what}`, async (context) => {
    const browser = browserWith("all", "project");
    const open = () => openChats(context, browser, agentNames, "/chats", refused);
    const { page, headings, settled } = await open();
    for (const filter of ["starred", "all", "starred"] as const)
      await settled(() => page.selection.setFilter(filter));
    assert.deepEqual([...new Set(headings)], ["", byName]);
    // This one starts from the list that the browser has saved.
    assert.deepEqual([...new Set((await open()).headings)], [byName]);
  });

primaryTest(
  "a page that opens with the starred chats has the names of projects",
  async (context) => {
    const { headings } = await openChats(context, browserWith("starred", "project"), agentNames);
    assert.deepEqual([...new Set(headings)], ["", byName]);
  },
);

primaryTest("a live list has the names of projects, also of those new to it", async (context) => {
  const starred = ["planner"];
  const browser = browserWith("starred", "machine");
  const { page, headings, settled } = await openChats(context, browser, starred);
  const socket = FakeWebSocket.last;
  // Answers at once, which is sooner than any read over HTTP.
  socket.send = (data) => {
    for (const watch of JSON.parse(data).sub as LiveWatch[]) {
      const name = nameOf(watch.method, watch.path, watch.body);
      if (readsList(name)) socket.push(watch, answerOf(name, starred));
    }
  };
  await settled(() => socket.open());
  headings.length = 0;
  await settled(() => page.selection.setGroup("project"));
  assert.deepEqual([...new Set(headings)], ["", "Website"]);

  starred.push("writer");
  await settled(() => page.selection.toggleFeaturedAgent({ name: "writer" }));
  assert.equal(headings.at(-1), byName);
});

primaryTest("the list by agent is about the starred ones under any filter", async (context) => {
  const browser = browserWith("all", "agent");
  const { page, asked, settled } = await openChats(context, browser, ["writer"]);
  await settled(() => page.selection.setFilter("starred"));
  assert.deepEqual(asked, [ofAgents(["writer"], 3)]);
});

primaryTest("a link to a chat opens with the agent that the saved list has", async (context) => {
  const browser = browserWith("starred", "project");
  await openChats(context, browser, ["writer"]);
  const { agents } = await openChats(context, browser, ["writer"], "/chats/run-1");
  assert.equal(agents[0], "writer");
});

for (const [agent, expected] of [
  ["writer", [ofAgents(["writer"], 150)]],
  // The link was written before `writer` was renamed from this.
  ["scribe", [ofAgents(["scribe"], 150), newestOf(5_000)]],
] as const)
  primaryTest(`a chat card that names ${agent} finds the chat`, async (context) => {
    const asked = serve(context);
    const { show } = openBrowser(context, browserWith("all", "flat"));
    const drawn: { title?: string; subtitle?: string }[] = [];
    // Nothing here can be drawn, so the card is called for what it would draw.
    function Card() {
      const card = ResourceBlock({ adiRef: { kind: "chat", agent, runId: "run-1" } });
      drawn.push(card.type(card.props).props.live ?? {});
      return null;
    }
    await show(<Card />);
    const { title, subtitle } = drawn.at(-1)!;
    assert.deepEqual([title, subtitle], ["Chat 1", "@writer · run-1"]);
    assert.deepEqual(asked, expected);
  });
