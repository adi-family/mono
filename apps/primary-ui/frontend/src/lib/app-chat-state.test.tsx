/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider, useQueries } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

import { useChatComposer } from "./app-chat-composer";
import { chatQueryKeys } from "./app-chat-queries";
import { AppChatProvider } from "./app-chat-state";
import { useChatThread } from "./app-chat-thread";

/**
 * Opens one conversation in the real chat providers, on a server that refuses to cancel a wait and
 * gives every other request the same answer. `window` and the container hold the few fields that
 * the providers and React read to run components that draw nothing.
 */
async function openConversation(context: TestContext) {
  const page = {} as {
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
    fetch: async (url: string) =>
      url.endsWith("/agents/await/ignore")
        ? Response.json({ ok: false, error: "no such await" }, { status: 400 })
        : Response.json({ name: "designer", run_id: "run-1", nodes: [], agents: [] }),
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  function Page() {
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

  /** Which chat queries `step` makes the page read, once everything it started has settled. */
  async function readBy(step: () => unknown) {
    read.clear();
    await act(async () => void (await step()));
    while (page.composer.pendingSend || cache.isFetching())
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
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
