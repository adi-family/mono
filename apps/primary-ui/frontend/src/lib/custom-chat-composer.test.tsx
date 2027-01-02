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
import {
  useCustomChatComposer,
  useCustomChatComposerActions,
  useCustomChatComposerSelector,
  useMessageMentions,
  visiblePendingMessages,
  type PendingCustomChatMessage,
} from "./custom-chat-composer";
import type { CustomChatMessage, CustomChatRoomView } from "./custom-chats";

const roomA = "/chats/custom/a";
const roomB = "/chats/custom/b";
const normalChat = "/chats/run-1";
const empty = {
  draft: "",
  reply: undefined as string | undefined,
  editing: undefined as string | undefined,
  context: undefined as string | undefined,
  error: null as string | null,
  savingEdit: false,
  sending: false,
  pending: [] as Array<{ text: string; status: string; error?: string; replyTo?: string }>,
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
 */
async function openRooms(t: TestContext) {
  let composer: ReturnType<typeof useCustomChatComposer> | null = null;
  let navigate: ReturnType<typeof useNavigate>;
  let mention: (handle: string) => void;
  let chats: object[] = [];
  const count = { pageDraws: 0, dockDraws: 0, parsed: 0 };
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

  function Dock({ roomId, source }: { roomId: string; source?: string }) {
    composer = useCustomChatComposer(roomId, source);
    count.dockDraws++;
    return null;
  }

  function Room() {
    const { roomId = "" } = useParams();
    const [search] = useSearchParams();
    const source = search.get("node") ?? undefined;
    const { send, setDraft, setAppContext } = useCustomChatComposerActions(roomId, source);
    useCustomChatComposerSelector(roomId, source, (state) => state.editingMessage?.id);
    useCustomChatComposerSelector(roomId, source, (state) => state.pendingMessages);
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
    count.pageDraws++;
    return (
      <>
        {room?.messages.map(({ id, text }) => (
          <Message
            key={id}
            mentions={mentions}
            onMentionClick={insertMentionHandle}
            onSendMessage={sendSnippet}
            onUpdateModelContext={setAppContext}
          >
            {text}
          </Message>
        ))}
        <Dock roomId={roomId} source={source} />
      </>
    );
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
    cache,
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
    /** How often `step` draws the page / dock, and how many messages are parsed for that. */
    async drawnBy(step: () => Promise<unknown>) {
      count.pageDraws = count.dockDraws = count.parsed = 0;
      await step();
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      return { ...count };
    },
    get composer() {
      assert.ok(composer, "a room is open");
      return composer;
    },
    /** What the open room shows. */
    get shown() {
      const {
        draft,
        replyingTo,
        editingMessage,
        appContext,
        error,
        savingEdit,
        sending,
        pendingMessages,
      } = page.composer;
      return {
        draft,
        reply: replyingTo?.id,
        editing: editingMessage?.id,
        context: appContext?.text,
        error,
        savingEdit,
        sending,
        pending: pendingMessages.map((m) => ({
          text: m.text,
          status: m.status,
          ...(m.error ? { error: m.error } : {}),
          ...(m.replyTo ? { replyTo: m.replyTo.id } : {}),
        })),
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

test("rapid consecutive sends queue in strict FIFO order without blocking the composer", async (t) => {
  const page = await openRooms(t);
  await page.change(({ setReplyingTo }) => setReplyingTo(said("m1")));
  const first = await page.send("first message");
  assert.equal(await first.ended, null, "composer send resolves immediately upon enqueueing");
  assert.equal(page.shown.draft, "");
  assert.equal(page.shown.reply, undefined);
  assert.equal(page.shown.savingEdit, false);
  assert.equal(page.requests.length, 1);

  // Immediately send a second and third message while #1 is still in flight.
  await page.change(({ setReplyingTo }) => setReplyingTo(said("m2")));
  const second = await page.send("second message");
  const third = await page.send("third message");
  assert.equal(await second.ended, null);
  assert.equal(await third.ended, null);

  // Only #1 has been posted so far; #2 and #3 wait in FIFO order behind it.
  assert.equal(page.requests.length, 1);
  assert.deepEqual(page.shown.pending, [
    { text: "first message", status: "sending", replyTo: "m1" },
    { text: "second message", status: "queued", replyTo: "m2" },
    { text: "third message", status: "queued" },
  ]);

  // Settle #1 -> #2 automatically starts sending.
  await page.answer(0, saved("a"));
  assert.equal(page.requests.length, 2);
  assert.deepEqual(page.requests[1].body, {
    id: "a",
    text: "second message",
    reply_to_id: "m2",
  });
  assert.deepEqual(page.shown.pending, [
    { text: "second message", status: "sending", replyTo: "m2" },
    { text: "third message", status: "queued" },
  ]);

  // Settle #2 -> #3 automatically starts sending.
  await page.answer(1, saved("a"));
  assert.equal(page.requests.length, 3);
  assert.deepEqual(page.requests[2].body, {
    id: "a",
    text: "third message",
  });
  assert.deepEqual(page.shown.pending, [{ text: "third message", status: "sending" }]);

  // Settle #3 -> queue is completely drained.
  await page.answer(2, saved("a"));
  assert.deepEqual(page.shown, empty);
});

test("a failed message stays failed in its own room, does not clobber active draft, and can be retried or dismissed", async (t) => {
  const page = await openRooms(t);
  await page.change(({ setReplyingTo, setAppContext }) => {
    setReplyingTo(said("m1"));
    setAppContext(context("3 rows"));
  });
  await page.send("for a only");

  // User starts typing a new draft in room A while #1 is in flight.
  await page.change(({ setDraft, setReplyingTo, setAppContext }) => {
    setDraft("@writer next thought");
    setReplyingTo(said("m2"));
    setAppContext(context("4 rows"));
  });

  await page.go(roomB);
  assert.deepEqual(page.shown, empty, "a pending message belongs to its own room only");
  await page.change(({ setDraft }) => setDraft("for b"));

  // #1 fails while viewing room B.
  await page.answer(0, refused());
  assert.deepEqual(page.shown, { ...empty, draft: "for b" });

  // Returning to room A shows the failed message inline and leaves the new draft untouched.
  await page.go(roomA);
  assert.equal(page.shown.draft, "@writer next thought");
  assert.equal(page.shown.reply, "m2");
  assert.equal(page.shown.context, "4 rows");
  assert.equal(page.shown.pending.length, 1);
  assert.equal(page.shown.pending[0]?.status, "failed");
  assert.equal(page.shown.pending[0]?.error, "no route to hub");

  // Retry re-sends the exact original payload (with original reply_to_id and MCP app context).
  const failedId = page.composer.pendingMessages[0]!.clientId;
  await page.change(({ retryPendingMessage }) => retryPendingMessage(failedId));
  assert.equal(page.requests.length, 2);
  assert.deepEqual(page.requests[1].body, page.requests[0].body);
  assert.equal(page.shown.pending[0]?.status, "sending");

  // If retry fails again, dismissing removes it without touching the composer draft.
  await page.answer(1, refused());
  assert.equal(page.shown.pending[0]?.status, "failed");
  await page.change(({ dismissPendingMessage }) => dismissPendingMessage(failedId));
  assert.equal(page.shown.pending.length, 0);
  assert.equal(page.shown.draft, "@writer next thought");
});

test("a message is not lost on network drop or invalid machine target", async (t) => {
  const page = await openRooms(t);
  await page.send("for a only");
  await page.go(normalChat);
  await page.answer(0, new TypeError("Failed to fetch"));
  await page.go(roomA);
  assert.equal(page.shown.pending.length, 1);
  assert.equal(page.shown.pending[0]?.text, "for a only");
  assert.equal(page.shown.pending[0]?.status, "failed");
  assert.ok(page.shown.pending[0]?.error);

  await page.go(`${roomA}?node=no.such.name`);
  await page.send("for nobody");
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  assert.equal(page.requests.length, 1);
  assert.equal(page.shown.pending.length, 1);
  assert.equal(page.shown.pending[0]?.status, "failed");
  assert.equal(page.shown.pending[0]?.error, "Choose a valid paired machine.");
});

test("agents that could not be asked are named in the room of the message", async (t) => {
  const page = await openRooms(t);
  await page.send("for a only");
  await page.go(roomB);
  await page.answer(0, saved("a", { dispatch_errors: ["designer: offline", "writer: busy"] }));
  assert.deepEqual(page.shown, empty);
  await page.go(roomA);
  assert.deepEqual(page.shown, {
    ...empty,
    error: "Message saved, but some agents failed: designer: offline; writer: busy",
  });
});

test("a message that is not from the composer leaves the composer as it is and awaits delivery", async (t) => {
  const page = await openRooms(t);
  await page.change(({ setDraft, setReplyingTo, setAppContext }) => {
    setDraft("half a mess");
    setReplyingTo(said("m1"));
    setAppContext(context("3 rows"));
  });
  const { ended } = await page.send("Show the chart", false);
  assert.deepEqual(page.requests[0].body, { id: "a", text: "Show the chart" });
  assert.equal(page.shown.draft, "half a mess");
  assert.equal(page.shown.reply, "m1");
  assert.equal(page.shown.context, "3 rows");
  assert.equal(page.shown.sending, true);
  assert.deepEqual(page.shown.pending, [{ text: "Show the chart", status: "sending" }]);

  await page.answer(0, refused());
  assert.equal(await ended, "no route to hub");
  assert.deepEqual(page.shown, {
    ...empty,
    draft: "half a mess",
    reply: "m1",
    context: "3 rows",
    error: "no route to hub",
  });
});

test("what was started in a room still belongs to it after a switch", async (t) => {
  const page = await openRooms(t);
  const { setDraft, setError } = page.composer;
  await page.go(roomB);
  await page.change(() => {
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
  await page.send("too late");
  await page.change(({ setDraft, discard }) => {
    setDraft("never sent");
    discard();
  });
  assert.deepEqual(page.shown, empty);
  await page.answer(0, refused());
  assert.deepEqual(page.shown, empty);
});

test("typing in the composer does not re-render the room page or re-parse messages", async (t) => {
  const page = await openRooms(t);
  const agents = ["designer", "writer"];

  const load = await page.drawnBy(() => page.receive(50, ...agents));
  assert.equal(load.parsed, 50);

  // Typing only redraws the Dock — ZERO Room page draws and ZERO Message parses!
  const typing = await page.drawnBy(() => page.change(({ setDraft }) => setDraft("Which one")));
  assert.equal(typing.pageDraws, 0, "typing must not re-render the CustomChat page");
  assert.ok(typing.dockDraws > 0, "typing updates the composer dock");
  assert.equal(typing.parsed, 0, "typing must not re-parse messages");

  const listChange = await page.drawnBy(() => page.list("New"));
  assert.equal(listChange.parsed, 0);

  const mentionClick = await page.drawnBy(() => page.mention("writer"));
  assert.equal(mentionClick.pageDraws, 0);
  assert.equal(mentionClick.parsed, 0);

  const newMsg = await page.drawnBy(() => page.receive(51, ...agents));
  assert.equal(newMsg.parsed, 1);

  const newAgent = await page.drawnBy(() => page.receive(51, ...agents, "editor"));
  assert.equal(newAgent.parsed, 51);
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

  await page.change(({ startEditing }) => startEditing(other));
  assert.deepEqual(page.shown, {
    ...empty,
    draft: "Second message",
    editing: "m2",
  });

  await page.change(({ cancelEditing }) => cancelEditing());
  assert.deepEqual(page.shown, { ...empty, draft: "unsent draft" });

  await page.change(({ startEditing }) => startEditing(original));
  const noop = await page.send("  Typo here  ");
  assert.equal(await noop.ended, null);
  assert.equal(page.requests.length, 0);
  assert.deepEqual(page.shown, { ...empty, draft: "unsent draft" });

  await page.change(({ startEditing }) => startEditing(original));
  const { ended } = await page.send("Fixed typo");
  assert.equal(page.requests.length, 1);
  assert.ok(page.requests[0].url.endsWith("/custom-chats/message/edit"));
  assert.deepEqual(page.requests[0].body, {
    id: "a",
    message_id: "m1",
    text: "Fixed typo",
  });
  assert.equal(page.shown.savingEdit, true);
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

  const programmatic = await page.send("Snippet action", false);
  assert.ok(page.requests[0].url.endsWith("/custom-chats/message"));
  await page.answer(0, saved("a"));
  assert.equal(await programmatic.ended, null);
  assert.deepEqual(page.shown, { ...empty, draft: "Before", editing: "m1" });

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

  await page.change(({ setReplyingTo }) => setReplyingTo(said("m2")));
  assert.deepEqual(page.shown, { ...empty, draft: "keep me", reply: "m2" });
});

test("sending stickers queues consecutively while keeping the unsent text draft intact", async (t) => {
  const page = await openRooms(t);
  await page.change(({ setDraft, setReplyingTo }) => {
    setDraft("still typing");
    setReplyingTo(said("m1"));
  });

  await act(async () => {
    await page.composer.sendSticker("[sticker:vibe-ship-it]");
    await page.composer.sendSticker("[sticker:vibe-thumbs-up]");
  });

  assert.equal(page.requests.length, 1);
  assert.deepEqual(page.requests[0].body, {
    id: "a",
    text: "[sticker:vibe-ship-it]",
    reply_to_id: "m1",
  });
  assert.equal(page.shown.draft, "still typing");
  assert.deepEqual(page.shown.pending, [
    { text: "[sticker:vibe-ship-it]", status: "sending", replyTo: "m1" },
    { text: "[sticker:vibe-thumbs-up]", status: "queued" },
  ]);

  // First sticker fails -> marked failed inline, second sticker still advances, draft untouched!
  await page.answer(0, refused());
  assert.equal(page.shown.draft, "still typing");
  assert.equal(page.requests.length, 2);
  assert.deepEqual(page.requests[1].body, {
    id: "a",
    text: "[sticker:vibe-thumbs-up]",
  });
  assert.deepEqual(page.shown.pending, [
    { text: "[sticker:vibe-ship-it]", status: "failed", error: "no route to hub", replyTo: "m1" },
    { text: "[sticker:vibe-thumbs-up]", status: "sending" },
  ]);

  // Second sticker succeeds -> removed, first remains failed for Retry/Dismiss.
  await page.answer(1, saved("a"));
  assert.deepEqual(page.shown.pending, [
    { text: "[sticker:vibe-ship-it]", status: "failed", error: "no route to hub", replyTo: "m1" },
  ]);
});

test("staged files upload per room, send without text, and can be retried after failure", async (t) => {
  const page = await openRooms(t);
  const file = new File(["hello"], "report.pdf", { type: "application/pdf" });

  await page.change(({ addFiles }) => addFiles([file]));
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

  assert.equal(page.composer.attachments.length, 1);
  assert.equal(page.composer.attachments[0]?.status, "ready");

  await page.go(roomB);
  assert.equal(page.composer.attachments.length, 0);
  await page.go(roomA);
  assert.equal(page.composer.attachments.length, 1);

  await page.send("");
  assert.deepEqual(page.requests[0].body, {
    id: "a",
    text: "",
    attachments: ["att-report-pdf"],
  });
  assert.equal(page.composer.attachments.length, 0);
  assert.equal(page.composer.pendingMessages.length, 1);
  assert.equal(page.composer.pendingMessages[0]?.attachments?.[0]?.id, "att-report-pdf");

  // Failed delivery keeps the pending item with its attachments ready for Retry.
  await page.answer(0, refused());
  assert.equal(page.composer.pendingMessages[0]?.status, "failed");
  const failedId = page.composer.pendingMessages[0]!.clientId;

  await page.change(({ retryPendingMessage }) => retryPendingMessage(failedId));
  assert.deepEqual(page.requests[1].body, {
    id: "a",
    text: "",
    attachments: ["att-report-pdf"],
  });
  await page.answer(1, saved("a"));
  assert.equal(page.composer.pendingMessages.length, 0);
});

test("visiblePendingMessages deduplicates in-flight WS arrivals without hiding queued duplicates", () => {
  const ownMsg = (id: string, text: string): CustomChatMessage => ({
    id,
    sender_kind: "user",
    sender_id: "local",
    sender_label: "You",
    text,
    at: 10,
  });

  const serverBefore = [ownMsg("m1", "ok")];
  const pending: PendingCustomChatMessage[] = [
    {
      clientId: "p1",
      text: "ok",
      at: 20,
      status: "sending",
      fromComposer: true,
      baselineLastMessageId: "m1",
    },
    {
      clientId: "p2",
      text: "ok",
      at: 21,
      status: "queued",
      fromComposer: true,
      baselineLastMessageId: "m1",
    },
  ];

  // Before WS push: both p1 and p2 are visible even though an older "ok" exists at m1.
  const beforeWs = visiblePendingMessages(serverBefore, pending, { viewerId: "local" });
  assert.deepEqual(
    beforeWs.map((m) => m.clientId),
    ["p1", "p2"],
  );

  // WS push delivers m2 ("ok") before POST resolves: p1 is deduplicated, p2 stays visible!
  const afterWs = visiblePendingMessages([...serverBefore, ownMsg("m2", "ok")], pending, {
    viewerId: "local",
  });
  assert.deepEqual(
    afterWs.map((m) => m.clientId),
    ["p2"],
  );
});
