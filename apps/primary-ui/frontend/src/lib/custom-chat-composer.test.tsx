/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  MemoryRouter,
  Route,
  Routes,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";

import { AppChatProvider } from "./app-chat-state";
import { useCustomChatComposer } from "./custom-chat-composer";
import type { CustomChatMessage } from "./custom-chats";

const roomA = "/chats/custom/a";
const roomB = "/chats/custom/b";
const normalChat = "/chats/run-1";
const empty = { draft: "", reply: undefined, context: undefined, error: null, sending: false };

const said = (id: string): CustomChatMessage => ({
  id,
  sender_kind: "agent",
  sender_id: "designer",
  sender_label: "Designer",
  text: "Which color?",
  at: 1,
});
const context = (text: string) => ({ toolName: "chart", serverId: "stats", text });
const saved = (id: string, more = {}) =>
  Response.json({
    room: { id, title: id, participants: [], messages: [], created_at: 1, updated_at: 1 },
    running_agents: [],
    ...more,
  });
const refused = () => Response.json({ ok: false, error: "no route to hub" }, { status: 502 });

/**
 * Opens room a in the real chat providers, on a server that holds each message until the test
 * answers it. As in the app, one page serves all rooms and goes away when a normal chat is opened.
 * `window` and the container hold the few fields that the providers and React read to run
 * components that draw nothing.
 */
async function openRooms(t: TestContext) {
  let composer: ReturnType<typeof useCustomChatComposer> | null = null;
  let navigate: ReturnType<typeof useNavigate>;
  const requests: {
    url: string;
    body: Record<string, unknown>;
    settle: (answer: Response | Error) => void;
  }[] = [];

  const globals: Record<string, unknown> = {
    IS_REACT_ACT_ENVIRONMENT: true,
    window: {
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: true }),
      HTMLIFrameElement: class {},
    },
    fetch: async (url: string, init?: RequestInit) => {
      if (!url.endsWith("/custom-chats/message")) return Response.json({ nodes: [], agents: [] });
      return new Promise<Response>((resolve, reject) => {
        requests.push({
          url,
          body: JSON.parse(String(init?.body)),
          settle: (answer) => (answer instanceof Error ? reject(answer) : resolve(answer)),
        });
      });
    },
  };
  const originals = Object.keys(globals).map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  Object.assign(globalThis, globals);

  function Room() {
    const { roomId = "" } = useParams();
    const [search] = useSearchParams();
    composer = useCustomChatComposer(roomId, search.get("node") ?? undefined);
    return null;
  }
  function NormalChat() {
    composer = null;
    return null;
  }
  function Address() {
    navigate = useNavigate();
    return null;
  }
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    addEventListener() {},
    ownerDocument: { nodeType: 9, addEventListener() {} },
  } as unknown as Element);
  const cache = new QueryClient();
  t.after(async () => {
    await act(async () => root.unmount());
    cache.clear();
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={cache}>
        <MemoryRouter initialEntries={[roomA]}>
          <AppChatProvider>
            <Address />
            <Routes>
              <Route path="/chats/custom/:roomId" element={<Room />} />
              <Route path="*" element={<NormalChat />} />
            </Routes>
          </AppChatProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  );

  const page = {
    requests,
    get composer() {
      assert.ok(composer, "a room is open");
      return composer;
    },
    /** What the open room shows. */
    get shown() {
      const { draft, replyingTo, appContext, error, sending } = page.composer;
      return { draft, reply: replyingTo?.id, context: appContext?.text, error, sending };
    },
    go: (path: string) => act(async () => navigate(path)),
    change: (step: (composer: ReturnType<typeof useCustomChatComposer>) => void) =>
      act(async () => step(page.composer)),
    /** Starts a send. `ended` resolves to the reason why it failed, or to null. */
    async send(text: string, fromComposer = true) {
      let ended!: Promise<string | null>;
      await act(async () => {
        ended = page.composer.send(text, { fromComposer }).then(
          () => null,
          (error: Error) => error.message,
        );
      });
      return { ended };
    },
    /** The server answers message `n`, or the connection to it breaks. */
    answer: (n: number, answer: Response | Error) =>
      act(async () => {
        requests[n].settle(answer);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }),
  };
  return page;
}

test("what is prepared in a room is still there after a visit to another chat", async (t) => {
  const page = await openRooms(t);
  await page.change(({ setDraft, setReplyingTo, setAppContext }) => {
    setDraft("half a mess");
    setReplyingTo(said("m1"));
    setAppContext(context("3 rows"));
  });
  const prepared = { ...empty, draft: "half a mess", reply: "m1", context: "3 rows" };
  assert.deepEqual(page.shown, prepared);

  // A room of another machine is another room, also when it has the same id.
  for (const other of [roomB, `${roomA}?node=studio`]) {
    await page.go(other);
    assert.deepEqual(page.shown, empty, other);
    await page.go(roomA);
    assert.deepEqual(page.shown, prepared, `after ${other}`);
  }
  await page.go(normalChat);
  await page.go(roomA);
  assert.deepEqual(page.shown, prepared, "after a normal chat");
});

test("a message that fails after a switch goes back to its own room", async (t) => {
  const page = await openRooms(t);
  await page.change(({ setReplyingTo, setAppContext }) => {
    setReplyingTo(said("m1"));
    setAppContext(context("3 rows"));
  });
  const { ended } = await page.send("for a only");
  assert.deepEqual(page.shown, { ...empty, sending: true });

  await page.go(roomB);
  assert.deepEqual(page.shown, empty, "a pending message holds up its own room only");
  await page.change(({ setDraft }) => setDraft("for b"));
  await page.answer(0, refused());
  assert.equal(await ended, "no route to hub", "whoever sent the message learns of the failure");
  assert.deepEqual(page.shown, { ...empty, draft: "for b" });

  await page.go(roomA);
  assert.deepEqual(page.shown, {
    draft: "for a only",
    reply: "m1",
    context: "3 rows",
    error: "no route to hub",
    sending: false,
  });
  await page.send(page.composer.draft);
  assert.deepEqual(page.requests[1].body, {
    id: "a",
    text: "[Context from MCP App chart (stats)]\n3 rows\n\nfor a only",
    reply_to_id: "m1",
  });
  assert.deepEqual(page.requests[1].body, page.requests[0].body, "sent again as it was");
});

test("a message is not lost with the connection, or when it cannot even be sent", async (t) => {
  const page = await openRooms(t);
  const { ended } = await page.send("for a only");
  await page.go(normalChat);
  await page.answer(0, new TypeError("Failed to fetch"));
  await ended;
  await page.go(roomA);
  assert.equal(page.shown.draft, "for a only");
  assert.ok(page.shown.error);
  assert.equal(page.shown.sending, false);

  await page.go(`${roomA}?node=no.such.name`);
  assert.equal(await (await page.send("for nobody")).ended, "Choose a valid paired machine.");
  assert.equal(page.requests.length, 1);
  assert.deepEqual(page.shown, {
    ...empty,
    draft: "for nobody",
    error: "Choose a valid paired machine.",
  });
});

test("a failed message goes above what was written since", async (t) => {
  const page = await openRooms(t);
  await page.change(({ setReplyingTo, setAppContext }) => {
    setReplyingTo(said("m1"));
    setAppContext(context("3 rows"));
  });
  await page.send("the first one");
  await page.change(({ setDraft, setReplyingTo, setAppContext }) => {
    setDraft("@writer ");
    setReplyingTo(said("m2"));
    setAppContext(context("4 rows"));
  });
  await page.answer(0, refused());
  assert.deepEqual(page.shown, {
    draft: "the first one\n\n@writer ",
    reply: "m2",
    context: "4 rows",
    error: "no route to hub",
    sending: false,
  });
});

test("a room sends one message at a time and keeps the next one", async (t) => {
  const page = await openRooms(t);
  await page.send("the first one");
  await page.go(roomB);
  await page.go(roomA);
  await page.change(({ setDraft, setReplyingTo }) => {
    setDraft("the second one");
    setReplyingTo(said("m2"));
  });
  const next = { ...empty, draft: "the second one", reply: "m2" };
  const second = await page.send("the second one");
  assert.equal(await second.ended, "A message is already being sent.");
  assert.deepEqual(page.shown, { ...next, sending: true });

  await page.answer(0, saved("a"));
  assert.deepEqual(page.shown, next);
  await page.send("the second one");
  assert.deepEqual(
    page.requests.map(({ body }) => body),
    [
      { id: "a", text: "the first one" },
      { id: "a", text: "the second one", reply_to_id: "m2" },
    ],
  );
});

test("agents that could not be asked are named in the room of the message", async (t) => {
  const page = await openRooms(t);
  const { ended } = await page.send("for a only");
  await page.go(roomB);
  await page.answer(0, saved("a", { dispatch_errors: ["designer: offline", "writer: busy"] }));
  assert.equal(await ended, null);
  assert.deepEqual(page.shown, empty);
  await page.go(roomA);
  assert.deepEqual(page.shown, {
    ...empty,
    error: "Message saved, but some agents failed: designer: offline; writer: busy",
  });
});

test("a message that is not from the composer leaves the composer as it is", async (t) => {
  const page = await openRooms(t);
  await page.change(({ setDraft, setReplyingTo, setAppContext }) => {
    setDraft("half a mess");
    setReplyingTo(said("m1"));
    setAppContext(context("3 rows"));
  });
  const prepared = { ...empty, draft: "half a mess", reply: "m1", context: "3 rows" };
  const { ended } = await page.send("Show the chart", false);
  assert.deepEqual(page.requests[0].body, { id: "a", text: "Show the chart" });
  assert.deepEqual(page.shown, { ...prepared, sending: true });
  await page.answer(0, refused());
  assert.equal(await ended, "no route to hub");
  assert.deepEqual(page.shown, { ...prepared, error: "no route to hub" });
});

test("what was started in a room still belongs to it after a switch", async (t) => {
  const page = await openRooms(t);
  const { setDraft, setError } = page.composer;
  await page.go(roomB);
  await page.change(() => {
    // Dictation can bring several pieces before the page is drawn again.
    for (const words of ["one", "two"]) setDraft((current) => `${current} ${words}`.trim());
    setError("The name could not be saved.");
  });
  assert.deepEqual(page.shown, empty);
  await page.go(roomA);
  assert.deepEqual(page.shown, {
    ...empty,
    draft: "one two",
    error: "The name could not be saved.",
  });
});

test("a deleted room leaves nothing behind, also when its last message fails", async (t) => {
  const page = await openRooms(t);
  const { ended } = await page.send("too late");
  await page.change(({ setDraft, discard }) => {
    setDraft("never sent");
    discard();
  });
  assert.deepEqual(page.shown, empty);
  await page.answer(0, refused());
  assert.equal(await ended, "no route to hub");
  assert.deepEqual(page.shown, empty);
});
