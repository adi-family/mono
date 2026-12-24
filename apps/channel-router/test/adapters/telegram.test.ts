import { describe, it, expect, vi, afterEach } from "vitest";

import { telegramAdapter, telegramInstallUrl } from "../../src/adapters/telegram";
import type { Env } from "../../src/types";

function env(overrides: Partial<Env> = {}): Env {
  return {
    ROUTER_SECRET: "s",
    ROUTER_ADMIN_SECRET: "a",
    TELEGRAM_BOT_TOKEN: "bot-token",
    TELEGRAM_SECRET_TOKEN: "webhook-secret",
    TELEGRAM_BOT_USERNAME: "AdiBot",
    NODE_CONNECTION: undefined as never,
    REGISTER_LIMITER: undefined as never,
    ROUTING_KEYS: undefined as never,
    ...overrides,
  };
}

function update(message: unknown, updateId = 1): unknown {
  return { update_id: updateId, message };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const NOW = 1_700_000_000;

describe("telegram verify", () => {
  it("accepts the configured secret token header", async () => {
    const req = new Request("https://router.example/webhook/telegram", {
      headers: { "x-telegram-bot-api-secret-token": "webhook-secret" },
    });
    expect(await telegramAdapter.verify(req, env(), NOW)).toBe(true);
  });

  it("rejects a missing header", async () => {
    const req = new Request("https://router.example/webhook/telegram");
    expect(await telegramAdapter.verify(req, env(), NOW)).toBe(false);
  });

  it("rejects a wrong header", async () => {
    const req = new Request("https://router.example/webhook/telegram", {
      headers: { "x-telegram-bot-api-secret-token": "nope" },
    });
    expect(await telegramAdapter.verify(req, env(), NOW)).toBe(false);
  });

  it("rejects when the deployment has no secret configured", async () => {
    const req = new Request("https://router.example/webhook/telegram", {
      headers: { "x-telegram-bot-api-secret-token": "webhook-secret" },
    });
    expect(await telegramAdapter.verify(req, env({ TELEGRAM_SECRET_TOKEN: undefined }), NOW)).toBe(
      false,
    );
  });
});

describe("telegram routingKey", () => {
  it("is the chat id, as a string", () => {
    const payload = update({ message_id: 1, chat: { id: 555 }, text: "hi" });
    expect(telegramAdapter.routingKey(payload)).toBe("555");
  });

  it("is null for an update with no message", () => {
    expect(telegramAdapter.routingKey({ update_id: 1 })).toBeNull();
  });
});

describe("telegram chatMove", () => {
  it.each([
    ["the last message of the group", { chat: { id: -555 }, migrate_to_chat_id: -1001234567890 }],
    ["the first of the supergroup", { chat: { id: -1001234567890 }, migrate_from_chat_id: -555 }],
  ])("reads both ids from %s", (_, message) => {
    const move = telegramAdapter.chatMove!(update({ message_id: 1, ...message }));
    expect(move).toEqual({ from: "-555", to: "-1001234567890" });
  });

  it("is null for any other update", () => {
    const message = { message_id: 1, chat: { id: -555 }, text: "hi" };
    expect(telegramAdapter.chatMove!(update(message))).toBeNull();
    expect(telegramAdapter.chatMove!({ update_id: 1 })).toBeNull();
  });
});

describe("telegram extractLinkCode", () => {
  it("extracts the code from /start <code>", () => {
    const payload = update({ message_id: 1, chat: { id: 555 }, text: "/start abc123" });
    expect(telegramAdapter.extractLinkCode!(payload)).toEqual({ code: "abc123", thread: "555" });
  });

  it("says which topic the code was sent in", () => {
    const chat = { id: 555 };
    const payload = update({ message_id: 1, chat, message_thread_id: 7, text: "/start abc123" });
    expect(telegramAdapter.extractLinkCode!(payload)).toEqual({ code: "abc123", thread: "555:7" });
  });

  it("returns an empty code for a bare /start", () => {
    const payload = update({ message_id: 1, chat: { id: 555 }, text: "/start" });
    expect(telegramAdapter.extractLinkCode!(payload)).toEqual({ code: "", thread: "555" });
  });

  it("returns null for an ordinary message", () => {
    const payload = update({ message_id: 1, chat: { id: 555 }, text: "hello there" });
    expect(telegramAdapter.extractLinkCode!(payload)).toBeNull();
  });

  // Passed on as an ordinary message, the code would let whoever runs that node use it.
  it("extracts the code of a rich message too, and does not pass it on", async () => {
    const command = { type: "bot_command", text: "/start@AdiBot", bot_command: "/start@AdiBot" };
    const blocks = [{ type: "paragraph", text: [command, " abc123"] }];
    const payload = update({ message_id: 1, chat: { id: 555 }, rich_message: { blocks } });
    expect(telegramAdapter.extractLinkCode!(payload)).toEqual({ code: "abc123", thread: "555" });
    expect(await telegramAdapter.normalize(payload, "conn-1")).toEqual([]);
  });
});

describe("telegram normalize", () => {
  it("produces one ChannelMessage per update", async () => {
    const payload = update(
      { message_id: 1, chat: { id: 555 }, from: { id: 42, username: "alice" }, text: "hello" },
      99,
    );
    const messages = await telegramAdapter.normalize(payload, "conn-1");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      v: 1,
      id: "telegram:99",
      provider: "telegram",
      connection: "conn-1",
      thread: "555",
      sender: { id: "42", name: "alice" },
      text: "hello",
      raw_kind: "message",
    });
  });

  it("never normalizes a /start into an ordinary message", async () => {
    const payload = update({ message_id: 1, chat: { id: 555 }, text: "/start code" });
    expect(await telegramAdapter.normalize(payload, "conn-1")).toEqual([]);
  });

  it.each([
    ["a caption", "what is this?", /^what is this\?\n\n\[A photo was attached\./],
    ["no caption", undefined, /^\[A photo was attached\./],
  ])("mentions a photo with %s, and gives no address for it", async (_, caption, text) => {
    // `getFile` as Telegram answers it. The file's address is this path behind the bot's token.
    const fetchMock = vi.fn(async () =>
      Response.json({ ok: true, result: { file_path: "photos/big.jpg" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const payload = update({
      message_id: 1,
      chat: { id: 555 },
      caption,
      photo: [
        { file_id: "small", width: 10, height: 10 },
        { file_id: "big", width: 800, height: 600 },
      ],
    });
    const messages = await telegramAdapter.normalize(payload, "conn-1");
    expect(JSON.stringify(messages)).not.toContain("bot-token");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toMatch(text);
    expect(messages[0].attachments).toEqual([]);
  });

  const file = { file_id: "f", file_unique_id: "u" };
  const gif = { ...file, file_name: "cat.mp4" };
  const groceries = { title: "Groceries", tasks: [{ id: 1, text: "milk" }] };
  const chess = { title: "Chess", description: "", photo: [file], text: "1. Alice - 10" };

  it.each([
    ["a voice message", { voice: file }, "A voice message was attached"],
    ["audio", { audio: { ...file, file_name: "a.mp3" } }, "An audio file was attached: a.mp3"],
    ["a video", { video: file }, "A video was attached"],
    ["a video message", { video_note: file }, "A video message was attached"],
    // Telegram fills in `document` for an animation as well.
    ["an animation", { document: gif, animation: gif }, "An animation was attached: cat.mp4"],
    ["a document", { document: { ...file, file_name: "a.pdf" } }, "A document was attached: a.pdf"],
    ["a document without a name", { document: file }, "A document was attached"],
    ["a sticker", { sticker: file }, "A sticker was attached"],
    ["a location", { location: { latitude: 38.7, longitude: -9.1 } }, "A location was attached"],
    ["a contact", { contact: { phone_number: "+351900000000" } }, "A contact was attached"],
    ["a poll", { poll: { id: "1", question: "Lunch?" } }, "A poll was attached"],
    ["a dice roll", { dice: { emoji: "🎲", value: 4 } }, "A dice roll was attached"],
    ["a story", { story: { id: 1, chat: { id: 556 } } }, "A story was attached"],
    ["a checklist", { checklist: groceries }, "A checklist was attached"],
    ["paid media", { paid_media: { star_count: 5, paid_media: [] } }, "Paid media was attached"],
    ["a game", { game: chess }, "A game was attached"],
    ["a widget", { widget: { html: "<p>hi</p>" } }, "A widget was attached"],
    [
      "an invoice",
      { invoice: { title: "T-shirt", total_amount: 1500 } },
      "An invoice was attached",
    ],
    ["a giveaway", { giveaway: { chats: [], winner_count: 3 } }, "A giveaway was attached"],
    [
      "the winners of a giveaway",
      { giveaway_winners: { winner_count: 3, winners: [] } },
      "A list of giveaway winners was attached",
    ],
  ])("mentions %s that has no caption", async (_, content, what) => {
    const payload = update({ message_id: 1, chat: { id: 555 }, ...content });
    const messages = await telegramAdapter.normalize(payload, "conn-1");
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toBe(`[${what}. This channel cannot pass it on.]`);
    expect(messages[0].attachments).toEqual([]);
  });

  it("puts a caption before the note", async () => {
    const payload = update({
      message_id: 1,
      chat: { id: 555 },
      caption: "sum this up",
      document: { ...file, file_name: "a.pdf" },
    });
    const messages = await telegramAdapter.normalize(payload, "conn-1");
    expect(messages.map((message) => message.text)).toEqual([
      "sum this up\n\n[A document was attached: a.pdf. This channel cannot pass it on.]",
    ]);
  });

  it.each([
    ["a join", { new_chat_members: [{ id: 43, first_name: "Bob" }] }],
    ["a new title", { new_chat_title: "Team" }],
    ["a new chat photo", { new_chat_photo: [file] }],
    ["a pin", { pinned_message: { message_id: 1, chat: { id: 555 }, text: "read me" } }],
  ])("forwards nothing for %s", async (_, content) => {
    const payload = update({ message_id: 2, chat: { id: 555 }, from: { id: 43 }, ...content });
    expect(await telegramAdapter.normalize(payload, "conn-1")).toEqual([]);
  });

  it.each([
    ["a text", { text: "what is new?" }],
    ["a photo with a caption", { caption: "what is this?", photo: [file] }],
    ["a live location", { location: { latitude: 38.7, longitude: -9.1, live_period: 3600 } }],
    ["a checklist", { checklist: groceries }],
    ["a game", { game: chess }],
  ])("forwards %s once, and no change of it", async (_, content) => {
    const message = { message_id: 1, chat: { id: 555 }, ...content };
    expect(await telegramAdapter.normalize(update(message), "conn-1")).toHaveLength(1);
    const change = { update_id: 2, edited_message: message };
    expect(await telegramAdapter.normalize(change, "conn-1")).toEqual([]);
  });

  it("gives a forum topic its own thread id", async () => {
    const payload = update({
      message_id: 1,
      chat: { id: 555 },
      message_thread_id: 7,
      text: "in a topic",
    });
    const messages = await telegramAdapter.normalize(payload, "conn-1");
    expect(messages[0].thread).toBe("555:7");
  });
});

/** Telegram gives a message from its rich text editor as nested blocks, and no `text`. */
describe("telegram normalize -- rich messages", () => {
  const photo = [{ file_id: "big", width: 800, height: 600 }];
  const paragraph = (text: unknown) => ({ type: "paragraph", text });
  const item = (label: string, text: string) => ({ label, blocks: [paragraph(text)] });

  it.each<[string, unknown[], string]>([
    ["paragraphs", [paragraph("one"), { type: "divider" }, paragraph("two")], "one\n\ntwo"],
    [
      "nested formatting",
      [paragraph(["Is ", { type: "bold", text: ["it ", { type: "italic", text: "up" }] }, "?"])],
      "Is it up?",
    ],
    [
      "an emoji and a formula in a line",
      [
        paragraph([
          { type: "custom_emoji", custom_emoji_id: "1", alternative_text: "🚀" },
          " at ",
          { type: "mathematical_expression", expression: "2^{10}" },
        ]),
      ],
      "🚀 at 2^{10}",
    ],
    ["a formula of its own", [{ type: "mathematical_expression", expression: "a^2" }], "a^2"],
    ["code", [{ type: "pre", text: "make\nmake test", language: "sh" }], "make\nmake test"],
    [
      "a list",
      [{ type: "list", items: [item("1.", "build"), item("2.", "test")] }],
      "1. build\n2. test",
    ],
    [
      "a list in a list",
      [
        {
          type: "list",
          items: [
            {
              label: "•",
              blocks: [paragraph("build"), { type: "list", items: [item("•", "macOS")] }],
            },
            item("•", "test"),
          ],
        },
      ],
      "• build\n  • macOS\n• test",
    ],
    [
      "a list with checkboxes",
      [
        {
          type: "list",
          items: [
            { ...item("•", "build"), has_checkbox: true, is_checked: true },
            { ...item("•", "test"), has_checkbox: true },
          ],
        },
      ],
      "[x] build\n[ ] test",
    ],
    [
      "a table",
      [
        {
          type: "table",
          cells: [
            [{ text: "host", is_header: true }, { text: "since" }, { text: "state" }],
            [{ text: "a" }, { valign: "top" }, { text: { type: "bold", text: "up" } }],
          ],
          caption: "Hosts",
        },
      ],
      "host | since | state\na |  | up\nHosts",
    ],
    [
      // Telegram repeats the only paragraph of an expandable quote as the `text` of the quote.
      "an expandable quote",
      [
        {
          type: "expandable_blockquote",
          blocks: [paragraph("It works.")],
          text: "It works.",
          credit: "Alice",
        },
      ],
      "It works.\nAlice",
    ],
    [
      "a pull quote",
      [{ type: "pullquote", text: "It works.", credit: "Alice" }],
      "It works.\nAlice",
    ],
    [
      "a collapsible block",
      [{ type: "details", summary: "Log", blocks: [paragraph("one"), paragraph("two")] }],
      "Log\none\n\ntwo",
    ],
    [
      "a question about a photo",
      [paragraph("What is this?"), { type: "photo", photo, caption: { text: "from today" } }],
      "What is this?\n\nfrom today\n[A photo was attached. This channel cannot pass it on.]",
    ],
    [
      "whom a photo is from",
      [{ type: "photo", photo, caption: { text: "The bridge", credit: "Alice" } }],
      "The bridge\nAlice\n[A photo was attached. This channel cannot pass it on.]",
    ],
    [
      "a voice message",
      [{ type: "voice_note", voice_note: { file_id: "f" } }],
      "[A voice message was attached. This channel cannot pass it on.]",
    ],
    [
      "nothing that can be read",
      [{ type: "unsupported" }],
      "[A rich text message was attached. This channel cannot pass it on.]",
    ],
  ])("pass on %s", async (_, blocks, text) => {
    const payload = update({ message_id: 1, chat: { id: 555 }, rich_message: { blocks } });
    const messages = await telegramAdapter.normalize(payload, "conn-1");
    expect(messages.map((message) => message.text)).toEqual([text]);
  });

  // Every update is searched for a link code, in chats that nobody has linked as well.
  it("passes on the rest when a block has a form it does not know", async () => {
    const blocks = [paragraph("one"), { type: "new", items: [{ text: "?" }] }, paragraph("two")];
    const payload = update({ message_id: 1, chat: { id: 555 }, rich_message: { blocks } });
    expect(telegramAdapter.extractLinkCode!(payload)).toBeNull();
    const messages = await telegramAdapter.normalize(payload, "conn-1");
    expect(messages.map((message) => message.text)).toEqual(["one\n\ntwo"]);
  });
});

describe("telegram send", () => {
  it("posts to sendMessage with the bot token and chat id", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await telegramAdapter.send({ routingKey: "555", text: "hi there" }, { botToken: "bot-token" });

    expect(fetchMock).toHaveBeenCalledOnce();
    const [calledUrl, init] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe("https://api.telegram.org/botbot-token/sendMessage");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      chat_id: "555",
      text: "hi there",
    });
  });

  it("throws when telegram rejects the send", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("bad", { status: 400 })),
    );
    await expect(
      telegramAdapter.send({ routingKey: "555", text: "hi" }, { botToken: "bot-token" }),
    ).rejects.toThrow();
  });
});

describe("telegram send -- replies over the 4096-character limit", () => {
  /** Answers `sendMessage` by Telegram's own rule for `text` (1-4096 characters, not all
   * whitespace) and returns the texts it accepted, in the order they arrived. */
  function stubTelegram(): string[] {
    const delivered: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const { chat_id, text } = JSON.parse(init?.body as string);
        expect(chat_id).toBe("555");
        if (text.length > 4096 || text.trim() === "") return new Response("{}", { status: 400 });
        delivered.push(text);
        return new Response("{}", { status: 200 });
      }),
    );
    return delivered;
  }

  function send(text: string): Promise<void> {
    return telegramAdapter.send({ routingKey: "555", text }, { botToken: "bot-token" });
  }

  it("delivers a long reply whole, as several messages in order", async () => {
    const delivered = stubTelegram();
    // 9,000 characters, every word different, so a lost, repeated or reordered piece shows.
    const text = Array.from({ length: 1500 }, (_, i) => `${10_000 + i} `).join("");
    await send(text);
    expect(delivered).toHaveLength(3);
    expect(delivered.join("")).toBe(text);
  });

  it("stops at the first message telegram refuses", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("{}", { status: 200 }))
      .mockResolvedValueOnce(new Response("{}", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(send("x".repeat(9000))).rejects.toThrow("http 429 (message 2 of 3)");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Cloudflare caps a Worker at six open connections; the local runtime does not, so a body left
  // unread would only show up as a stall on a long reply in production.
  it("releases every response body", async () => {
    const responses: Response[] = [];
    const respond = async () => {
      const res = new Response("{}", { status: 200 });
      responses.push(res);
      return res;
    };
    vi.stubGlobal("fetch", vi.fn(respond));
    await send("x".repeat(9000));
    expect(responses.map((res) => res.bodyUsed)).toEqual([true, true, true]);
  });

  it.each([
    ["blank line", `${"word\n".repeat(400)}\n`, "word\n".repeat(600)],
    ["newline, with no blank line in reach", `${"word ".repeat(400)}\n`, "word ".repeat(600)],
    ["space, with no newline in reach", `${"x".repeat(2000)} `, "y".repeat(3000)],
  ])("cuts after the last %s", async (_where, first, second) => {
    const delivered = stubTelegram();
    await send(first + second);
    expect(delivered).toEqual([first, second]);
  });

  it("never cuts through a surrogate pair", async () => {
    const delivered = stubTelegram();
    // After the one-unit "x", character 4096 is the first half of an emoji.
    const text = `x${"😀".repeat(3000)}`;
    await send(text);
    expect(delivered.map((message) => message.length)).toEqual([4095, 1906]);
    expect(delivered.join("")).toBe(text);
  });

  it("sends no message for whitespace a cut leaves on its own", async () => {
    const delivered = stubTelegram();
    await send(`\n\n${"x".repeat(4096)}\n\n`);
    expect(delivered).toEqual(["x".repeat(4096)]);
  });

  it("fills ten messages before cutting anything", async () => {
    const delivered = stubTelegram();
    const text = "x".repeat(10 * 4096);
    await send(text);
    expect(delivered).toHaveLength(10);
    expect(delivered.join("")).toBe(text);
  });

  it("cuts a reply too long for ten messages and says so at the end", async () => {
    const delivered = stubTelegram();
    await send("word ".repeat(20_000));
    expect(delivered).toHaveLength(10);
    expect(delivered.join("")).toMatch(/^(word )+\n\n\[[^\]]*too long for Telegram[^\]]*\]$/);
  });
});

describe("telegram send -- topics", () => {
  const GROUP = "-1001234567890";
  const TOPIC = `${GROUP}:7`;
  const LONG = "x".repeat(9000); // three messages

  interface SendMessage {
    chat_id: string;
    message_thread_id?: number;
    text: string;
  }

  /** Answers `sendMessage` with the status `statusFor` gives, and returns what it was sent and the
   * responses, in order. */
  function stubTelegram(statusFor: (message: SendMessage, index: number) => number = () => 200) {
    const sent: SendMessage[] = [];
    const responses: Response[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const message = JSON.parse(init?.body as string) as SendMessage;
        const status = statusFor(message, sent.length);
        sent.push(message);
        const res = new Response("{}", { status });
        responses.push(res);
        return res;
      }),
    );
    return { sent, responses };
  }

  function send(thread: string | undefined, text: string): Promise<void> {
    return telegramAdapter.send({ routingKey: GROUP, thread, text }, { botToken: "bot-token" });
  }

  /** Which topic each message was sent to, and how much of the text it held. */
  function places(sent: SendMessage[]): Array<[number | undefined, number]> {
    return sent.map((message) => [message.message_thread_id, message.text.length]);
  }

  it("answers in the topic the thread names", async () => {
    const { sent } = stubTelegram();
    await send(TOPIC, "hi there");
    expect(sent).toEqual([{ chat_id: GROUP, message_thread_id: 7, text: "hi there" }]);
  });

  it("sends every message of a long reply to that topic", async () => {
    const { sent } = stubTelegram();
    await send(TOPIC, LONG);
    expect(places(sent)).toEqual([
      [7, 4096],
      [7, 4096],
      [7, 808],
    ]);
  });

  it.each([
    ["no thread, as from an older node", undefined],
    ["the thread of a chat without topics", GROUP],
    ["a topic of another chat", "-1009876543210:7"],
    ["a topic that is not a number", `${GROUP}:general`],
  ])("names no topic for %s", async (_, thread) => {
    const { sent } = stubTelegram();
    await send(thread, "hi there");
    expect(sent).toEqual([{ chat_id: GROUP, text: "hi there" }]);
  });

  it("answers in the chat itself when telegram refuses the topic", async () => {
    const { sent, responses } = stubTelegram((message) => (message.message_thread_id ? 400 : 200));
    await send(TOPIC, LONG);
    expect(places(sent)).toEqual([
      [7, 4096],
      [undefined, 4096],
      [undefined, 4096],
      [undefined, 808],
    ]);
    expect(responses.map((res) => res.bodyUsed)).toEqual([true, true, true, true]);
  });

  it("sends the rest to the chat itself when the topic is closed half-way", async () => {
    const { sent } = stubTelegram((_message, index) => (index === 1 ? 400 : 200));
    await send(TOPIC, LONG);
    expect(places(sent)).toEqual([
      [7, 4096],
      [7, 4096],
      [undefined, 4096],
      [undefined, 808],
    ]);
  });

  it("throws when telegram refuses the message without the topic too", async () => {
    const { sent } = stubTelegram(() => 400);
    await expect(send(TOPIC, LONG)).rejects.toThrow("http 400 (message 1 of 3)");
    expect(places(sent)).toEqual([
      [7, 4096],
      [undefined, 4096],
    ]);
  });

  it.each([403, 429, 500])("does not leave the topic over http %i", async (status) => {
    const { sent } = stubTelegram(() => status);
    await expect(send(TOPIC, "hi there")).rejects.toThrow(`http ${status}`);
    expect(places(sent)).toEqual([[7, 8]]);
  });
});

describe("telegram send -- a group that became a supergroup", () => {
  const GROUP = "-555";
  const SUPERGROUP = "-1001234567890";
  const LONG = Array.from({ length: 1500 }, (_, i) => `${10_000 + i} `).join(""); // three messages

  /** Telegram, where the group becomes a supergroup once it has taken `before` messages. Returns
   * what each chat has taken, what was refused, and all responses. */
  function stubTelegram(before: number) {
    const taken: Array<{ chat_id: string; message_thread_id?: number; text: string }> = [];
    const refused: string[] = [];
    const responses: Response[] = [];
    const answer = (body: unknown, status: number) => {
      responses.push(Response.json(body, { status }));
      return responses.at(-1)!;
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const message = JSON.parse(init?.body as string);
        if (message.chat_id === GROUP && taken.length >= before) {
          refused.push(message.chat_id);
          return answer({ ok: false, parameters: { migrate_to_chat_id: Number(SUPERGROUP) } }, 400);
        }
        taken.push(message);
        return answer({ ok: true }, 200);
      }),
    );
    return { taken, refused, responses };
  }

  function send(text: string, follow?: (routingKey: string) => Promise<boolean>): Promise<void> {
    const reply = { routingKey: GROUP, thread: `${GROUP}:7`, text };
    return telegramAdapter.send(reply, { botToken: "bot-token" }, follow);
  }

  it("goes on there with a long reply, and says nothing twice", async () => {
    const { taken, refused, responses } = stubTelegram(1);
    const follow = vi.fn(async () => true);
    await send(LONG, follow);
    expect(taken.map(({ chat_id, message_thread_id }) => [chat_id, message_thread_id])).toEqual([
      [GROUP, 7],
      [SUPERGROUP, undefined],
      [SUPERGROUP, undefined],
    ]);
    expect(taken.map(({ text }) => text).join("")).toBe(LONG);
    expect(refused).toEqual([GROUP]);
    expect(follow.mock.calls).toEqual([[SUPERGROUP]]);
    expect(responses.map((res) => res.bodyUsed)).toEqual([true, true, true, true]);
  });

  it.each([
    ["the router says no", async () => false],
    ["there is nobody to ask", undefined],
  ])("sends nothing there when %s", async (_, follow) => {
    const { taken } = stubTelegram(0);
    await expect(send("hi", follow)).rejects.toThrow("is a supergroup now");
    expect(taken).toEqual([]);
  });

  it.each([
    ["another reason", '{"ok":false,"parameters":{"retry_after":5}}'],
    ["no reason", "{}"],
    ["a page that is not Telegram's", "<html>Bad Request</html>"],
  ])("does not ask to move over a refusal with %s", async (_, body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(body, { status: 400 })),
    );
    const follow = vi.fn(async () => true);
    await expect(send("hi", follow)).rejects.toThrow("http 400");
    expect(follow).not.toHaveBeenCalled();
  });
});

describe("telegram setThinking", () => {
  const chat = { routingKey: "555", thread: "555" };

  it("sends a typing chat action for a bare chat thread", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await telegramAdapter.setThinking!(chat, { botToken: "bot-token" }, "thinking…");

    expect(fetchMock).toHaveBeenCalledOnce();
    const [calledUrl, init] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe("https://api.telegram.org/botbot-token/sendChatAction");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      chat_id: "555",
      action: "typing",
    });
  });

  it("includes message_thread_id for a forum topic's thread key", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const topic = { ...chat, thread: "555:7" };
    await telegramAdapter.setThinking!(topic, { botToken: "bot-token" }, "thinking…");

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      chat_id: "555",
      action: "typing",
      message_thread_id: 7,
    });
  });

  it.each(["556", "556:7", "5555", "@somebody"])(
    "refuses thread %s, not in this chat",
    async (thread) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      await expect(
        telegramAdapter.setThinking!({ ...chat, thread }, { botToken: "bot-token" }, "thinking…"),
      ).rejects.toThrow("another chat");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("is a no-op when clearing -- there's no cancel call to make", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await telegramAdapter.setThinking!(chat, { botToken: "bot-token" }, "");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws when telegram rejects the chat action", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("bad", { status: 400 })),
    );
    await expect(
      telegramAdapter.setThinking!(chat, { botToken: "bot-token" }, "thinking…"),
    ).rejects.toThrow("http 400");
  });
});

describe("telegram requests that get no answer", () => {
  const credential = { botToken: "bot-token" };
  const chat = { routingKey: "555", thread: "555" };

  it.each([
    ["sendMessage", () => telegramAdapter.send({ ...chat, text: "hi" }, credential)],
    ["sendChatAction", () => telegramAdapter.setThinking!(chat, credential, "thinking…")],
  ])("keep the address of %s out of the error", async (method, call) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        // workerd's own words for a redirect loop: it lists every address it tried.
        throw new TypeError(`Too many redirects.${url}, ${url}`);
      }),
    );
    const error = (await call().catch((e: unknown) => e)) as Error;
    expect(error.message).toBe(`telegram ${method} failed: no answer`);
    expect(error.cause).toBeUndefined();
  });
});

describe("telegramInstallUrl", () => {
  it("builds the t.me deep link", () => {
    expect(telegramInstallUrl(env(), "abc123")).toBe("https://t.me/AdiBot?start=abc123");
  });

  it("is null without a configured bot username", () => {
    expect(telegramInstallUrl(env({ TELEGRAM_BOT_USERNAME: undefined }), "abc123")).toBeNull();
  });
});
