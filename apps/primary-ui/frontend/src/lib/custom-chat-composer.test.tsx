/// <reference types="node" />
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { QueryClient, QueryClientProvider, skipToken, useQuery } from "@tanstack/react-query";
import { act, memo, useCallback, useMemo, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import {
  MemoryRouter,
  Route,
  Routes,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";

import type { ChatMarkdown } from "../components/ChatMarkdown";
import { useChatList } from "./app-chat-list";
import { chatQueryKeys } from "./app-chat-queries";
import { AppChatProvider } from "./app-chat-state";
import { useCustomChatComposer, useMessageMentions } from "./custom-chat-composer";
import type { CustomChatMessage, CustomChatRoomView } from "./custom-chats";

const roomA = "/chats/custom/a";
const roomB = "/chats/custom/b";
const normalChat = "/chats/run-1";
const empty = {
  draft: "",
  reply: undefined,
  editing: undefined,
  context: undefined,
  error: null,
  sending: false,
};

const said = (id: string): CustomChatMessage => ({
  id,
  sender_kind: "agent",
  sender_id: "designer",
  sender_label: "Designer",
  text: "Which color?",
  at: 1,
});
const context = (text: string) => ({ toolName: "chart", serverId: "stats", text });
const view = (id: string, messages = 0, agents: string[] = []): CustomChatRoomView => ({
  room: {
    id,
    title: id,
    participants: agents.map((agent) => ({ kind: "agent", id: agent, label: agent })),
    messages: Array.from({ length: messages }, (_, n) => said(`m${n}`)),
    created_at: 1,
    updated_at: 1,
  },
  running_agents: [],
});
const saved = (id: string, more = {}) => Response.json({ ...view(id), ...more });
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
  let mention: (handle: string) => void;
  let chats: object[] = [];
  const count = { draws: 0, parsed: 0 };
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
      if (url.endsWith("/agents/attachment")) {
        const name =
          (init?.headers as Record<string, string> | undefined)?.["X-Adi-Filename"] ?? "file";
        return Response.json({
          id: `att-${name.replace(/[^a-zA-Z0-9]/g, "-")}`,
          name,
          media_type:
            (init?.headers as Record<string, string> | undefined)?.["Content-Type"] ??
            "application/octet-stream",
          size: 4,
        });
      }
      if (!url.endsWith("/custom-chats/message") && !url.endsWith("/custom-chats/message/edit"))
        return Response.json({ nodes: [], agents: chats });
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

  /** Stands in for ChatMarkdown, which is memoised as well and parses its text when it is drawn. */
  const Message = memo(function Message(_props: ComponentProps<typeof ChatMarkdown>) {
    count.parsed++;
    return null;
  });
  function Room() {
    const { roomId = "" } = useParams();
    const [search] = useSearchParams();
    const source = search.get("node") ?? undefined;
    composer = useCustomChatComposer(roomId, source);
    const { send, setDraft, setAppContext } = composer;
    useChatList();
    const queryKey = chatQueryKeys.customChat(roomId, source);
    const room = useQuery<CustomChatRoomView>({ queryKey, queryFn: skipToken }).data?.room;
    // As on the page, this is another list after each new message.
    const targets = useMemo(
      () =>
        room?.participants.map(({ kind, id, label }) => ({ handle: id, id, label, kind })) ?? [],
      [room],
    );
    const { mentions, insertMentionHandle } = useMessageMentions({
      targets,
      setDraft,
      onInsert: (draft) => page.inserted.push(draft),
    });
    mention = insertMentionHandle;
    const sendSnippet = useCallback((text: string) => send(text, { fromComposer: false }), [send]);
    count.draws++;
    return room?.messages.map(({ id, text }) => (
      <Message
        key={id}
        mentions={mentions}
        onMentionClick={insertMentionHandle}
        onSendMessage={sendSnippet}
        onUpdateModelContext={setAppContext}
      >
        {text}
      </Message>
    ));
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
    /** The drafts that a click on a mention has left, in order. */
    inserted: [] as string[],
    /** A click on a mention in a message. */
    mention: (handle: string) => act(async () => mention(handle)),
    /** Room a is read again. */
    receive: (messages: number, ...agents: string[]) =>
      act(async () =>
        cache.setQueryData(chatQueryKeys.customChat("a"), view("a", messages, agents)),
      ),
    /** The chat list is read again, with a chat of this title in it. */
    list: (title: string) =>
      act(async () => {
        chats = [{ name: "designer", runs: [{ run_id: "run-1", title }] }];
        await cache.invalidateQueries({ queryKey: chatQueryKeys.allIndexes });
      }),
    /** How often `step` draws the page, and how many messages are parsed for that. */
    async drawnBy(step: () => Promise<unknown>) {
      count.draws = count.parsed = 0;
      await step();
      // React Query passes new data on in a timer, which was set before this one.
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      return { ...count };
    },
    get composer() {
      assert.ok(composer, "a room is open");
      return composer;
    },
    /** What the open room shows. */
    get shown() {
      const { draft, replyingTo, editingMessage, appContext, error, sending } = page.composer;
      return {
        draft,
        reply: replyingTo?.id,
        editing: editingMessage?.id,
        context: appContext?.text,
        error,
        sending,
      };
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
    editing: undefined,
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
    editing: undefined,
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

test("a message is parsed when it arrives, and not each time the page is drawn", async (t) => {
  const page = await openRooms(t);
  const agents = ["designer", "writer"];
  const steps = {
    "the room is read": () => page.receive(50, ...agents),
    "somebody types": () => page.change(({ setDraft }) => setDraft("Which one")),
    "the chat list changes": () => page.list("New"),
    "a mention is clicked": () => page.mention("writer"),
    "a message arrives": () => page.receive(51, ...agents),
    "an agent joins": () => page.receive(51, ...agents, "editor"),
  };
  const parsed: Record<string, number> = {};
  for (const [what, step] of Object.entries(steps)) {
    const drawn = await page.drawnBy(step);
    assert.ok(drawn.draws > 0, `the page is drawn when ${what}`);
    parsed[what] = drawn.parsed;
  }
  assert.deepEqual(parsed, {
    "the room is read": 50,
    "somebody types": 0,
    "the chat list changes": 0,
    "a mention is clicked": 0,
    "a message arrives": 1,
    "an agent joins": 51,
  });
});

test("a click on a mention adds it to the draft of the open room", async (t) => {
  const page = await openRooms(t);
  await page.change(({ setDraft }) => setDraft("Which one, "));
  await page.mention("designer");
  await page.mention("writer");
  await page.go(roomB);
  await page.mention("editor");
  assert.equal(page.shown.draft, "@editor ");
  await page.go(roomA);
  assert.equal(page.shown.draft, "Which one, @designer @writer ");
  assert.deepEqual(page.inserted, [
    "Which one, @designer ",
    "Which one, @designer @writer ",
    "@editor ",
  ]);
});

test("editing a message stashes draft, skips unchanged saves, and posts edits", async (t) => {
  const page = await openRooms(t);
  const original: CustomChatMessage = {
    id: "m1",
    sender_kind: "user",
    sender_id: "local",
    sender_label: "You",
    text: "Typo here",
    at: 1,
  };
  const other: CustomChatMessage = {
    id: "m2",
    sender_kind: "user",
    sender_id: "local",
    sender_label: "You",
    text: "Second message",
    at: 2,
  };

  await page.change(({ setDraft, setReplyingTo }) => {
    setDraft("unsent draft");
    setReplyingTo(said("m0"));
  });
  await page.change(({ startEditing }) => startEditing(original));
  assert.deepEqual(page.shown, {
    ...empty,
    draft: "Typo here",
    editing: "m1",
  });

  // Switching to edit another message preserves the original stashed draft.
  await page.change(({ startEditing }) => startEditing(other));
  assert.deepEqual(page.shown, {
    ...empty,
    draft: "Second message",
    editing: "m2",
  });

  // Cancelling restores the stashed draft.
  await page.change(({ cancelEditing }) => cancelEditing());
  assert.deepEqual(page.shown, { ...empty, draft: "unsent draft" });

  // Starting edit and submitting unchanged text skips the network request and restores draft.
  await page.change(({ startEditing }) => startEditing(original));
  const noop = await page.send("  Typo here  ");
  assert.equal(await noop.ended, null);
  assert.equal(page.requests.length, 0);
  assert.deepEqual(page.shown, { ...empty, draft: "unsent draft" });

  // Submitting modified text sends to /custom-chats/message/edit and restores stashed draft.
  await page.change(({ startEditing }) => startEditing(original));
  const { ended } = await page.send("Fixed typo");
  assert.equal(page.requests.length, 1);
  assert.ok(page.requests[0].url.endsWith("/custom-chats/message/edit"));
  assert.deepEqual(page.requests[0].body, {
    id: "a",
    message_id: "m1",
    text: "Fixed typo",
  });
  await page.answer(0, saved("a"));
  assert.equal(await ended, null);
  assert.deepEqual(page.shown, { ...empty, draft: "unsent draft" });
});

test("a failed edit restores edit state in its own room and keeps programmatic sends separate", async (t) => {
  const page = await openRooms(t);
  const original: CustomChatMessage = {
    id: "m1",
    sender_kind: "user",
    sender_id: "local",
    sender_label: "You",
    text: "Before",
    at: 1,
  };

  await page.change(({ setDraft, startEditing }) => {
    setDraft("keep me");
    startEditing(original);
  });

  // Programmatic send does not disturb open edit mode.
  const programmatic = await page.send("Snippet action", false);
  assert.ok(page.requests[0].url.endsWith("/custom-chats/message"));
  await page.answer(0, saved("a"));
  assert.equal(await programmatic.ended, null);
  assert.deepEqual(page.shown, { ...empty, draft: "Before", editing: "m1" });

  // Failed edit after switching rooms restores edit mode and text back in room A.
  const failed = await page.send("After edit");
  await page.go(roomB);
  await page.answer(1, refused());
  assert.equal(await failed.ended, "no route to hub");
  assert.deepEqual(page.shown, empty);

  await page.go(roomA);
  assert.deepEqual(page.shown, {
    ...empty,
    draft: "After edit",
    editing: "m1",
    error: "no route to hub",
  });

  // Replying to a message while editing exits edit mode and restores the stashed draft.
  await page.change(({ setReplyingTo }) => setReplyingTo(said("m2")));
  assert.deepEqual(page.shown, { ...empty, draft: "keep me", reply: "m2" });
});

test("sending a sticker carries reply_to while keeping the unsent text draft intact", async (t) => {
  const page = await openRooms(t);
  await page.change(({ setDraft, setReplyingTo }) => {
    setDraft("still typing");
    setReplyingTo(said("m1"));
  });

  let ended!: Promise<string | null>;
  await act(async () => {
    ended = page.composer.sendSticker("[sticker:vibe-ship-it]").then(
      () => null,
      (error: Error) => error.message,
    );
  });
  assert.deepEqual(page.requests[0].body, {
    id: "a",
    text: "[sticker:vibe-ship-it]",
    reply_to_id: "m1",
  });
  assert.deepEqual(page.shown, { ...empty, draft: "still typing", sending: true });

  // If delivery fails, reply_to is restored and the text draft stays untouched.
  await page.answer(0, refused());
  assert.equal(await ended, "no route to hub");
  assert.deepEqual(page.shown, {
    ...empty,
    draft: "still typing",
    reply: "m1",
    error: "no route to hub",
  });
});

test("staged files upload per room, send without text, and restore on delivery failure", async (t) => {
  const page = await openRooms(t);
  const file = new File(["hello"], "report.pdf", { type: "application/pdf" });

  await page.change(({ addFiles }) => addFiles([file]));
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

  assert.equal(page.composer.attachments.length, 1);
  assert.equal(page.composer.attachments[0]?.status, "ready");

  // Staged attachments stay in room A across switches to room B and back.
  await page.go(roomB);
  assert.equal(page.composer.attachments.length, 0);
  await page.go(roomA);
  assert.equal(page.composer.attachments.length, 1);

  // Sending a file-only message works and passes the uploaded attachment id.
  const sent = await page.send("");
  assert.deepEqual(page.requests[0].body, {
    id: "a",
    text: "",
    attachments: ["att-report-pdf"],
  });
  assert.equal(page.composer.attachments.length, 0);

  // Failed delivery restores the staged file back into room A.
  await page.answer(0, refused());
  assert.equal(await sent.ended, "no route to hub");
  assert.equal(page.composer.attachments.length, 1);
  assert.equal(page.composer.attachments[0]?.name, "report.pdf");

  // Retry succeeds and clears the staged file.
  const retry = await page.send("See attached");
  assert.deepEqual(page.requests[1].body, {
    id: "a",
    text: "See attached",
    attachments: ["att-report-pdf"],
  });
  await page.answer(1, saved("a"));
  assert.equal(await retry.ended, null);
  assert.equal(page.composer.attachments.length, 0);
});
