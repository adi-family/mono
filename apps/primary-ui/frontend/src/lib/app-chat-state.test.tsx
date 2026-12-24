/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  environmentManager,
  QueryClient,
  QueryClientProvider,
  useQueries,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { updateUserConfig } from "./app-chat";
import { useChatComposer } from "./app-chat-composer";
import { useChatList } from "./app-chat-list";
import { chatQueryKeys } from "./app-chat-queries";
import { useChatSelection } from "./app-chat-selection";
import { AppChatProvider } from "./app-chat-state";
import { useChatThread } from "./app-chat-thread";

const tasks = async (count: number) => {
  for (let task = 0; task < count; task++) await new Promise((resolve) => setTimeout(resolve, 0));
};
const nextTask = () => act(() => tasks(1));

/**
 * Opens one conversation in the real chat providers, on a server that refuses to cancel a wait and
 * gives every other request that `answer` leaves to it the same answer. `window` and the container
 * hold the few fields that the providers and React read to run components that draw nothing.
 */
async function openConversation(
  context: TestContext,
  answer?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined,
) {
  const page = {} as {
    selection: ReturnType<typeof useChatSelection>;
    thread: ReturnType<typeof useChatThread>;
    list: ReturnType<typeof useChatList>;
    composer: ReturnType<typeof useChatComposer>;
  };
  const polls = new Set<{ run: () => void }>();
  /** What the page filed in the event log about its lists. */
  const reports: string[] = [];
  const cache = new QueryClient();
  const read = new Set<unknown>();
  cache.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.action.type === "fetch")
      read.add(event.query.queryKey[1]);
  });

  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: true }),
      HTMLIFrameElement: class {},
    },
    // Polls come due in `poll` only. During an action one would be taken for the action's own read.
    setInterval: (run: () => void) => {
      const timer = { run };
      polls.add(timer);
      return timer;
    },
    clearInterval: (timer: { run: () => void }) => polls.delete(timer),
    fetch: async (url: string, init?: RequestInit) => {
      if (url.endsWith("/diagnostics/report")) {
        const { area, level, message } = JSON.parse(String(init?.body));
        // Without the query of an address, which only says which view of a list was read.
        if (area === "Chats") reports.push(`${level}: ${message.replace(/\?[^)]*/, "")}`);
      }
      // Longer than the page needs to show that a read is out, as it is with a real server.
      await tasks(3);
      return (
        answer?.(url, init) ??
        (url.endsWith("/agents/await/ignore")
          ? Response.json({ ok: false, error: "no such await" }, { status: 400 })
          : Response.json({ name: "designer", run_id: "run-1", nodes: [], agents: [] }))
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

  function Page() {
    page.selection = useChatSelection();
    page.thread = useChatThread();
    page.list = useChatList();
    page.composer = useChatComposer();
    // What the sidebar, the new-chat page and the microphone read. Mounting those takes a DOM.
    useQueries({
      queries: [
        chatQueryKeys.customChats(),
        chatQueryKeys.userProfiles(),
        chatQueryKeys.allAgentThreads,
        chatQueryKeys.voice,
      ].map((queryKey) => ({ queryKey, queryFn: () => null })),
    });
    return null;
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

  /** Which chat queries `step` makes the page read, once everything it started has settled. */
  async function readBy(step: () => unknown) {
    read.clear();
    let running: Promise<unknown> | undefined;
    // Not awaited in here, because React would then draw nothing until the whole step is over.
    await act(async () => {
      running = Promise.resolve(step()).finally(() => (running = undefined));
    });
    while (running || page.composer.pendingSend || cache.isFetching()) await nextTask();
    // React Query gives the page an answer one task after the query has it.
    await nextTask();
    return [...read].sort();
  }
  /** Every poll of the page comes due at once, `times` times. */
  async function poll(times = 1) {
    for (let n = 0; n < times; n++) await readBy(() => [...polls].forEach(({ run }) => run()));
  }
  const opening = await readBy(() =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter initialEntries={["/chats/run-1?agent=designer"]}>
          <AppChatProvider>
            <Page />
          </AppChatProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );
  return { page, opening, readBy, poll, reports };
}

test("an action re-reads conversations, their lists and the user config, and Retry the whole chat", async (context) => {
  const { page, opening, readBy } = await openConversation(context);
  const afterAction = [
    "active-threads",
    "agent-threads",
    "conversation",
    "conversations",
    "user-config",
  ];
  const leftAlone = ["agents", "custom-chats", "fleet", "user-profiles", "voice"];
  assert.deepEqual(opening, [...afterAction, ...leftAlone].sort());

  const actions = {
    stop: () => page.thread.stopResponse(),
    answer: () => page.thread.submitAnswer("ask-1", ["yes"]),
    send: () => page.composer.sendMessage("hi"),
    "send from an app": () => page.composer.sendProgrammaticMessage("hi"),
    "cancel a wait": () => page.thread.cancelWaiting("wait-1"),
  };
  for (const [name, action] of Object.entries(actions))
    assert.deepEqual(await readBy(action), afterAction, name);
  // The refused cancel above also reads again, and that must not take its message down.
  assert.match(page.thread.actionError ?? "", /no longer waiting/);

  // Any of the queries may be the one that is failing.
  assert.deepEqual(await readBy(() => page.thread.refresh()), opening);
  assert.equal(page.thread.actionError, null);
});

test("a star click does what its label said, also when no user config has been read", async (context) => {
  let featured = ["planner"];
  let reads = 0;
  const { page, readBy } = await openConversation(context, (url, init) => {
    if (url.endsWith("/agents")) {
      const agents = [
        { name: "designer", starred: true },
        { name: "writer", starred: false },
      ];
      return Response.json({ agents });
    }
    if (!url.endsWith("/user/me/config")) return undefined;
    if (init?.method === "POST") featured = JSON.parse(String(init.body)).featured_agents;
    else if (++reads === 1)
      return Response.json({ ok: false, error: "restarting" }, { status: 503 });
    return Response.json({ featured_agents: featured });
  });
  const click = (agents: typeof page.selection.agents) =>
    readBy(async () => {
      for (const agent of agents) page.selection.toggleFeaturedAgent(agent);
      // Updates run one at a time, so this one settles after those of the clicks.
      await updateUserConfig((config) => config);
    });
  const stars = () => page.selection.agents.map((agent) => agent.starred);

  const asOpened = page.selection.agents;
  assert.equal(page.selection.hasUserConfig, false);
  assert.deepEqual(stars(), [true, false]);
  await click(asOpened);
  assert.deepEqual(featured, ["planner", "writer"]);
  assert.deepEqual(stars(), [false, true]);

  // A menu that has been open since then still offers to unstar the designer.
  await click(asOpened.slice(0, 1));
  assert.deepEqual(featured, ["planner", "writer"]);
});

/** Opens the chat on a machine that leaves a sent message unanswered until `fail` refuses it. */
async function openWithSlowSend(context: TestContext) {
  let refuse: (() => void) | undefined;
  let uploads = 0;
  const { page, readBy } = await openConversation(context, (url) => {
    if (url.endsWith("/agents/attachment")) return Response.json({ id: `file-${++uploads}` });
    if (!url.endsWith("/agents/run/reply")) return undefined;
    return new Promise((resolve) => {
      refuse = () => resolve(Response.json({ ok: false, error: "no route" }, { status: 502 }));
    });
  });
  const type = (text: string) => act(async () => page.composer.setDraft(text));
  return {
    page,
    type,
    attach: async (...names: string[]) => {
      await act(async () => page.composer.addImages(names.map((name) => new File(["x"], name))));
      while (page.composer.images.some((image) => image.status === "uploading")) await nextTask();
    },
    /** What the composer on the page does: it empties its box and hands over a message. */
    submit: async (typed: string, message = typed) => {
      await type(typed);
      await act(async () => {
        page.composer.setDraft("");
        await page.composer.sendMessage(message);
      });
    },
    fail: async () => {
      while (!refuse) await nextTask();
      await readBy(refuse);
      refuse = undefined;
      assert.equal(page.composer.pendingSend, null);
      assert.equal(page.composer.sendError, "no route");
    },
  };
}

test("a message that was not delivered returns above what has been typed since", async (context) => {
  const { page, type, submit, fail } = await openWithSlowSend(context);
  for (const [since, draft] of [
    ["two", "one\n\ntwo"],
    ["", "one"],
    [" \n", "one"],
  ]) {
    await submit("one");
    await type(since);
    await fail();
    assert.equal(page.composer.draft, draft);
  }

  // With the context of an MCP app, which the page takes off the composer as it sends.
  const withContext = "[Context from MCP App map (maps)]\nKyiv\n\none";
  await submit("one", withContext);
  await fail();
  assert.equal(page.composer.draft, withContext);
});

test("a live voice call that was not delivered returns above the draft that waited in the box", async (context) => {
  const { page, type, fail } = await openWithSlowSend(context);
  await type("typed");
  await act(() => page.composer.sendMessage("spoken"));
  await fail();
  assert.equal(page.composer.draft, "spoken\n\ntyped");
});

test("files return with their message, before those attached since and up to six", async (context) => {
  const { page, attach, submit, fail } = await openWithSlowSend(context);
  const files = () => page.composer.images.map((image) => image.name).join(" ");
  await attach("a", "b");
  await submit("");
  await attach("c");
  await fail();
  assert.equal(files(), "a b c");
  assert.equal(page.composer.imageError, null);

  await submit("");
  await attach("d", "e", "f", "g");
  assert.equal(page.composer.imageError, null);
  await fail();
  assert.equal(files(), "a b c d e f");
  assert.match(page.composer.imageError ?? "", /up to six/);
});

/** What the page asks a paired machine for: its list of chats, and its agents. */
const machineReads = ["/agents/runs/all", "/agents"];
const responding = "info: Responding again.";
/** The server's text for a request that got lost. It names the address, and each read has its own. */
const lost = (address: string) => `reaching studio: error sending request for url (${address})`;
const failureOf = (read: string) => `error: ${lost(`http://127.0.0.1:10080/api${read}`)}`;

/**
 * Opens the chat with a second machine, `studio`, whose reads named in `failing` get lost, or fail
 * with what `reasons` has for them.
 */
async function openWithStudio(context: TestContext, failing: readonly string[] = []) {
  const studio = { failing, reasons: {} as Record<string, () => string | Promise<string>> };
  const chat = await openConversation(context, (url) => {
    const [, machine, path] = /^\/api\/app(\/node\/studio\/api)?([^?]*)/.exec(url)!;
    if (machine && studio.failing.includes(path!)) {
      const address = url.replace("/api/app/node/studio", "http://127.0.0.1:10080");
      const reason = Promise.resolve(studio.reasons[path!]?.() ?? lost(address));
      return reason.then((error) => Response.json({ ok: false, error }, { status: 502 }));
    }
    const agents = [{ name: "designer", starred: true, runs: [{ run_id: "run-1", title: "Old" }] }];
    return machineReads.includes(path!) ? Response.json({ agents }) : undefined;
  });
  await chat.readBy(() => chat.page.selection.toggleSource("studio"));
  return { ...chat, studio };
}

for (const failing of [machineReads, ...machineReads.map((read) => [read])])
  test(`a machine that never answered ${failing.join(" or ")} is one error until it does`, async (context) => {
    const { poll, reports, studio } = await openWithStudio(context, failing);
    await poll(10);
    assert.deepEqual(reports, [failureOf(failing[0]!)]);

    studio.failing = [];
    await poll(10);
    assert.deepEqual(reports.slice(1), [responding]);
  });

test("an edit does not make a machine whose list is failing look back", async (context) => {
  const { page, readBy, poll, reports, studio } = await openWithStudio(context);
  await readBy(() => page.selection.setFilter("all"));
  const titles = () => page.list.sourceStates[1].conversations.map((row) => row.title);
  assert.deepEqual(titles(), ["Old"]);
  studio.failing = ["/agents/runs/all"];
  await poll();
  assert.deepEqual(reports, [failureOf("/agents/runs/all")]);

  for (const source of [undefined, "studio"]) {
    const ref = { agent: "designer", runId: "run-1", ...(source ? { source } : {}) };
    await readBy(() => page.list.renameChat(ref, "New"));
    assert.equal(page.list.mutationError, null);
  }
  await poll();
  assert.deepEqual(reports.slice(1), []);
  // The machine took the edit, so its row shows it although the list cannot be read again.
  assert.deepEqual(titles(), ["New"]);
});

test("rows from before an outage are not an answer", async (context) => {
  const { page, readBy, poll, reports, studio } = await openWithStudio(context);
  await readBy(() => page.selection.setFilter("mine"));
  studio.failing = ["/agents/runs/all"];
  await poll();
  assert.deepEqual(reports, [failureOf("/agents/runs/all")]);

  // This view still holds the rows that it was opened with.
  await readBy(() => page.selection.setFilter("all"));
  assert.deepEqual(reports.slice(1), []);

  // So does this one, and what the machine now answers is the same again.
  studio.failing = [];
  await readBy(() => page.selection.setFilter("mine"));
  assert.deepEqual(reports.slice(1), [responding]);
});

test("an outage is one error, whichever read fails first and whatever is opened in it", async (context) => {
  const { page, readBy, poll, reports, studio } = await openWithStudio(context);
  studio.failing = ["/agents"];
  await poll();
  studio.failing = machineReads;
  await poll(2);
  await readBy(() => page.selection.setFilter("mine"));
  // Deselects the machine, and selects it again.
  for (let click = 0; click < 2; click++) await readBy(() => page.selection.toggleSource("studio"));
  studio.failing = ["/agents"];
  await poll(2);
  assert.deepEqual(reports, [failureOf("/agents")]);

  studio.failing = [];
  await poll();
  assert.deepEqual(reports.slice(1), [responding]);
});

test("what a machine's agents failed with in an outage is no news once its list is back", async (context) => {
  const { poll, reports, studio } = await openWithStudio(context);
  const noData = "GraphQL response contained no data.";
  const noRoute = "the mesh gateway could not reach studio";
  studio.reasons = { "/agents/runs/all": () => noData, "/agents": () => noRoute };
  studio.failing = machineReads;
  await poll(2);
  assert.deepEqual(reports, [`error: ${noData}`]);

  // This read of the agents leaves with the one that brings the list back, and takes longer.
  studio.failing = ["/agents"];
  studio.reasons["/agents"] = () => tasks(20).then(() => "studio did not answer in time");
  await poll();
  assert.deepEqual(reports.slice(1), []);

  studio.failing = [];
  await poll();
  assert.deepEqual(reports.slice(1), [responding]);
});

test("an outage is reported also while the machine refuses its agents", async (context) => {
  const { poll, reports, studio } = await openWithStudio(context);
  const refused = 'Unknown field "adiReports" on type "Agent".';
  const refusing = { failing: ["/agents"], reasons: { "/agents": () => refused } };
  const down = { failing: machineReads, reasons: {} };
  for (const state of [refusing, down, refusing, { failing: [], reasons: {} }]) {
    Object.assign(studio, state);
    await poll(3);
  }
  assert.deepEqual(reports, [
    `error: ${refused}`,
    failureOf("/agents/runs/all"),
    `error: ${refused}`,
    responding,
  ]);
});
