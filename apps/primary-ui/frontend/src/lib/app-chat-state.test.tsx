/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider, useQueries } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { updateUserConfig } from "./app-chat";
import { useChatComposer } from "./app-chat-composer";
import { chatQueryKeys } from "./app-chat-queries";
import { useChatSelection } from "./app-chat-selection";
import { AppChatProvider } from "./app-chat-state";
import { useChatThread } from "./app-chat-thread";

/**
 * Opens one conversation in the real chat providers, on a server that refuses to cancel a wait and
 * gives every other request that `answer` leaves to it the same answer. `window` and the container
 * hold the few fields that the providers and React read to run components that draw nothing.
 */
async function openConversation(
  context: TestContext,
  answer?: (url: string, init?: RequestInit) => Response | undefined,
) {
  const page = {} as {
    selection: ReturnType<typeof useChatSelection>;
    thread: ReturnType<typeof useChatThread>;
    composer: ReturnType<typeof useChatComposer>;
  };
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
    // A poll that came due during an action would be taken for one of the action's own reads.
    setInterval: () => 0,
    fetch: async (url: string, init?: RequestInit) =>
      answer?.(url, init) ??
      (url.endsWith("/agents/await/ignore")
        ? Response.json({ ok: false, error: "no such await" }, { status: 400 })
        : Response.json({ name: "designer", run_id: "run-1", nodes: [], agents: [] })),
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  function Page() {
    page.selection = useChatSelection();
    page.thread = useChatThread();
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
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  const nextTask = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  /** Which chat queries `step` makes the page read, once everything it started has settled. */
  async function readBy(step: () => unknown) {
    read.clear();
    await act(async () => void (await step()));
    while (page.composer.pendingSend || cache.isFetching()) await nextTask();
    // React Query gives the page an answer one task after the query has it.
    await nextTask();
    return [...read].sort();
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
  return { page, opening, readBy };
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
