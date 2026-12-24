/**
 * The Telegram adapter.
 *
 * - `verify`: Telegram has no HMAC; it has a secret path segment instead, echoed back as
 *   `X-Telegram-Bot-Api-Secret-Token`.
 * - `routingKey`: `message.chat.id` -- a DM, group, or channel (Telegram calls all three
 *   "chat").
 * - `normalize`: one `ChannelMessage` per update, and none for an edit or for a service message
 *   (somebody joined, a message was pinned). What the rich text editor sends is passed on as plain
 *   text. A photo or any other file is mentioned in the text and not linked: Telegram's address for
 *   a file has the bot's token in it, and whoever has that can read and answer every chat on this
 *   deployment, not just their own.
 * - `extractLinkCode`: Telegram's own "link" is just another webhook -- `/start <code>` arrives
 *   as an ordinary `message` update, so there's no separate `GET /link/telegram` route; the
 *   webhook handler asks every adapter this instead. In a group this is `/start@<bot> <code>`
 *   (the regex below already strips the optional `@<bot>` mention), whether a human typed it or
 *   Telegram sent it automatically after a `?startgroup=<code>` link added the bot (ADI-MONO-125).
 *   An edit is read here, unlike in `normalize`: a code that was mistyped can be corrected.
 * - `chatMove`: a group that becomes a supergroup (a topic, a public name or many members make it
 *   one) gets a new id. A service message says so in the old chat and another in the new one, and
 *   `sendMessage` to the old id is refused with the new one in the answer.
 * - `send`: `POST .../sendMessage` with the one bot token this deployment holds, to the topic the
 *   reply's thread names or, once Telegram refuses that, to the chat without one. A reply too long
 *   for one Telegram message goes out as several, in order; a refusal part-way throws like any
 *   other, which leaves the messages before it in the chat.
 * - `setThinking`: `sendChatAction` with `action: "typing"` -- Telegram's own "thinking…"
 *   equivalent. There's no call to cancel it (it fades on its own after a few seconds, and
 *   posting a message to the chat ends it regardless), so a clearing call (`status === ""`) is
 *   a no-op rather than a second request.
 */
import type { ChannelAdapter, Env, OutboundReply } from "../types";
import { timingSafeEqual } from "../http";

export interface TelegramCredential {
  botToken: string;
}

interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
}

interface TelegramChat {
  id: number;
}

/** What a person can send besides text, and what the note about it calls it. An animation is looked
 * for before a document because Telegram fills in `document` for one as well. A venue has no entry
 * because Telegram fills in `location` for it, and a live photo none because it fills in `photo`.
 * Inside a rich message a voice message is a `voice_note`. */
const MEDIA = [
  ["photo", "A photo"],
  ["voice", "A voice message"],
  ["voice_note", "A voice message"],
  ["audio", "An audio file"],
  ["video", "A video"],
  ["video_note", "A video message"],
  ["animation", "An animation"],
  ["document", "A document"],
  ["sticker", "A sticker"],
  ["location", "A location"],
  ["contact", "A contact"],
  ["poll", "A poll"],
  ["checklist", "A checklist"],
  ["dice", "A dice roll"],
  ["story", "A story"],
  ["paid_media", "Paid media"],
  ["game", "A game"],
  ["widget", "A widget"],
  ["invoice", "An invoice"],
  ["giveaway", "A giveaway"],
  ["giveaway_winners", "A list of giveaway winners"],
] as const;

type Media = Partial<Record<(typeof MEDIA)[number][0], { file_name?: string }>>;

/** Text in a rich message: a string, a list of pieces, or an object around the text it formats. An
 * emoji and a formula have no `text`, but a field of their own, and a caption can have a `credit`. */
type RichText =
  | string
  | RichText[]
  | { text?: RichText; alternative_text?: string; expression?: string; credit?: RichText };

/** A block of a rich message, whatever its type: the fields that can hold something written. */
interface RichBlock extends Media {
  text?: RichText;
  expression?: string;
  summary?: RichText;
  blocks?: RichBlock[];
  items?: Array<{
    label: string;
    has_checkbox?: boolean;
    is_checked?: boolean;
    blocks: RichBlock[];
  }>;
  /** The rows of a table. */
  cells?: RichText[][];
  caption?: RichText;
  credit?: RichText;
}

interface TelegramMessage extends Media {
  message_id: number;
  message_thread_id?: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  caption?: string;
  /** What Telegram's rich text editor sends, in place of `text`. */
  rich_message?: { blocks: RichBlock[] };
  reply_to_message?: { message_id: number };
  /** In the last message of a group: the id of the supergroup it has become. */
  migrate_to_chat_id?: number;
  /** In the first message of that supergroup: the id of the group. */
  migrate_from_chat_id?: number;
}

interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
}

function messageOf(update: TelegramUpdate): { message: TelegramMessage; rawKind: string } | null {
  if (update.message) return { message: update.message, rawKind: "message" };
  if (update.edited_message) return { message: update.edited_message, rawKind: "edited_message" };
  if (update.channel_post) return { message: update.channel_post, rawKind: "channel_post" };
  return null;
}

/** The thread key: the chat, or `chat:topic`, which `send` and `setThinking` take apart again. */
function threadKey({ chat, message_thread_id }: TelegramMessage): string {
  return message_thread_id != null ? `${chat.id}:${message_thread_id}` : String(chat.id);
}

function startCommandArg(text: string): string | null {
  const match = /^\/start(?:@\w+)?(?:\s+(\S+))?/.exec(text.trim());
  if (!match) return null;
  return match[1] ?? "";
}

/** Stands in the text for something that is not passed on. With nothing written beside it, it is all
 * the text: a node drops a message with neither text nor attachments, and the sender would never get
 * an answer. */
function note(what: string, name?: string): string {
  return `[${what} was attached${name ? `: ${name}` : ""}. This channel cannot pass it on.]`;
}

function noteOn(sent: Media): string {
  const media = MEDIA.find(([field]) => sent[field]);
  if (!media) return "";
  const [field, what] = media;
  return note(what, sent[field]?.file_name);
}

function joined(parts: string[], separator: string): string {
  return parts.filter(Boolean).join(separator);
}

function plainText(text: RichText | undefined): string {
  if (!text) return "";
  if (typeof text === "string") return text;
  if (Array.isArray(text)) return text.map(plainText).join("");
  const own = text.expression ?? text.alternative_text ?? plainText(text.text);
  return joined([own, plainText(text.credit)], "\n");
}

function textOfBlock(block: RichBlock): string {
  const items = (block.items ?? []).map((item) => {
    const mark = item.has_checkbox ? (item.is_checked ? "[x]" : "[ ]") : item.label;
    return `${mark} ${textOfBlocks(item.blocks, "\n").replaceAll("\n", "\n  ")}`;
  });
  const rows = (block.cells ?? []).map((row) => row.map(plainText).join(" | "));
  // An expandable quote has its only paragraph in `text` as well.
  const own = block.blocks ? { ...block, text: textOfBlocks(block.blocks) } : block;
  return joined(
    [
      plainText(block.summary),
      plainText(own),
      ...items,
      ...rows,
      plainText(block.caption),
      noteOn(block),
    ],
    "\n",
  );
}

function textOfBlocks(blocks: RichBlock[], separator = "\n\n"): string {
  const texts = blocks.map((block) => {
    try {
      return textOfBlock(block);
    } catch {
      // Of a kind that is not known here, in a form of its own. An error would have Telegram deliver
      // the message again, to end the same way.
      return "";
    }
  });
  return joined(texts, separator);
}

function writtenIn({ text, caption, rich_message }: TelegramMessage): string {
  if (rich_message) return textOfBlocks(rich_message.blocks) || note("A rich text message");
  return text ?? caption ?? "";
}

/** Call a method of the Bot API. The bot's token is part of the address, and what `fetch` throws can
 * quote the address. An adapter's error is passed on to the node, so that exception ends here, and is
 * not kept as the `cause` either.
 *
 * A redirect is not followed, and left to the caller as the status it is. Telegram has none to give,
 * and over a loop of them workerd raises an unhandled rejection that lists every address it tried,
 * even though the exception is caught here. */
async function callBotApi(botToken: string, method: string, body: unknown): Promise<Response> {
  try {
    return await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "manual",
    });
  } catch {
    throw new Error(`telegram ${method} failed: no answer`);
  }
}

/** The id of the supergroup, if Telegram refused a message because the group has become one. Reads
 * the answer to its end either way, which frees its connection. */
async function supergroupIn(refusal: Response): Promise<string | null> {
  try {
    const { parameters } = (await refusal.json()) as {
      parameters?: { migrate_to_chat_id?: number };
    };
    return parameters?.migrate_to_chat_id ? String(parameters.migrate_to_chat_id) : null;
  } catch {
    return null; // not Telegram's JSON, but a proxy's error page
  }
}

/** Telegram refuses a longer `text` outright (400, "message is too long"). Compared against
 * `length`, which counts UTF-16 units and so is never less than Telegram's count of characters. */
const MAX_MESSAGE_LENGTH = 4096;

/** The most messages one reply may become: Telegram throttles a chat that gets too many at once,
 * and the node gives up on a `/send` after 15 seconds. */
const MAX_MESSAGES_PER_REPLY = 10;

const TRUNCATION_NOTE = "\n\n[The rest of this reply was cut: it is too long for Telegram.]";

/** Where to end a message of at most `limit` units taken from the front of a longer `text`: after
 * the last blank line in reach, else after the last newline, else after the last space. */
function cutPoint(text: string, limit: number): number {
  for (const separator of ["\n\n", "\n", " "]) {
    const at = text.lastIndexOf(separator, limit - separator.length);
    if (at !== -1) return at + separator.length;
  }
  // A cut between the halves of a surrogate pair would leave invalid Unicode in both messages.
  const last = text.charCodeAt(limit - 1);
  return last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
}

/** Split a reply into the messages that carry it, in order. */
function splitReply(text: string): string[] {
  if (text.length <= MAX_MESSAGE_LENGTH) return [text];

  const messages: string[] = [];
  let rest = text;
  while (rest.length > MAX_MESSAGE_LENGTH && messages.length < MAX_MESSAGES_PER_REPLY - 1) {
    const cut = cutPoint(rest, MAX_MESSAGE_LENGTH);
    messages.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > MAX_MESSAGE_LENGTH) {
    const cut = cutPoint(rest, MAX_MESSAGE_LENGTH - TRUNCATION_NOTE.length);
    rest = rest.slice(0, cut) + TRUNCATION_NOTE;
  }
  messages.push(rest);
  // A cut can leave whitespace on its own. Telegram refuses that as an empty message, which would
  // fail a reply whose every visible character is delivered.
  return messages.filter((message) => message.trim() !== "");
}

export const telegramAdapter: ChannelAdapter = {
  id: "telegram",

  async verify(req, env) {
    const header = req.headers.get("x-telegram-bot-api-secret-token");
    const secret = env.TELEGRAM_SECRET_TOKEN;
    if (!header || !secret) return false;
    return timingSafeEqual(header, secret);
  },

  routingKey(payload) {
    const found = messageOf(payload as TelegramUpdate);
    return found ? String(found.message.chat.id) : null;
  },

  extractLinkCode(payload) {
    const found = messageOf(payload as TelegramUpdate);
    if (!found) return null;
    const code = startCommandArg(writtenIn(found.message));
    return code === null ? null : { code, thread: threadKey(found.message) };
  },

  chatMove(payload) {
    // Of the message itself only: one that quotes such a message holds the same two fields.
    const { message } = payload as TelegramUpdate;
    if (message?.migrate_to_chat_id) {
      return { from: String(message.chat.id), to: String(message.migrate_to_chat_id) };
    }
    if (message?.migrate_from_chat_id) {
      return { from: String(message.migrate_from_chat_id), to: String(message.chat.id) };
    }
    return null;
  },

  async normalize(payload, connection) {
    const update = payload as TelegramUpdate;
    const found = messageOf(update);
    if (!found) return [];
    const { message, rawKind } = found;
    // A node cannot change a message it already has, so its agent would answer the edit as one more
    // question. Telegram also reports as an edit what nobody typed: every step of a live location,
    // every new score in a game.
    if (rawKind === "edited_message") return [];
    const written = writtenIn(message);

    // A /start is a link attempt, handled by the webhook route before normalize is ever
    // called on an ordinary message -- but guard here too, since normalize is a pure function
    // of its inputs and shouldn't assume the caller always checked first.
    if (startCommandArg(written) !== null) return [];

    const attached = noteOn(message);
    // Nothing at all is a service message, or media that has no entry in `MEDIA`. A node must not get
    // one of those: it takes the first sender it hears from for the owner of the chat, and that
    // could be somebody who has only just joined.
    if (!written && !attached) return [];

    return [
      {
        v: 1,
        id: `telegram:${update.update_id}`,
        provider: "telegram",
        connection,
        thread: threadKey(message),
        sender: {
          id: String(message.from?.id ?? message.chat.id),
          name: message.from?.username ?? message.from?.first_name ?? "unknown",
        },
        text: joined([written, attached], "\n\n"),
        attachments: [],
        reply_to: message.reply_to_message
          ? `telegram:${message.reply_to_message.message_id}`
          : undefined,
        raw_kind: rawKind,
        received_at: Date.now(),
      },
    ];
  },

  async send(reply: OutboundReply, credential: unknown, follow) {
    const { botToken } = credential as TelegramCredential;
    let chat = reply.routingKey;
    const post = (text: string, topic?: number) =>
      callBotApi(botToken, "sendMessage", { chat_id: chat, message_thread_id: topic, text });
    // The thread is whatever the node sent, and a topic of another chat means nothing in this one.
    const [chatId, messageThreadId] = (reply.thread ?? "").split(":");
    let topic = chatId === reply.routingKey ? Number(messageThreadId) || undefined : undefined;

    const messages = splitReply(reply.text);
    for (const [index, text] of messages.entries()) {
      let res = await post(text, topic);
      if (res.status === 400) {
        const supergroup = await supergroupIn(res);
        if (supergroup && !(await follow?.(supergroup))) {
          throw new Error(
            "telegram sendMessage failed: the group is a supergroup now, linked to another ADI or to none",
          );
        }
        if (supergroup || topic !== undefined) {
          // Telegram refuses a topic that was closed or deleted since the question, and a chain of
          // replies in a group without topics, which has a `message_thread_id` as well. It says so in
          // words alone, so any 400 gets one try without the topic. Any other cause fails again.
          topic = undefined;
          chat = supergroup ?? chat;
          res = await post(text);
        }
      }
      if (!res.ok) {
        throw new Error(
          `telegram sendMessage failed: http ${res.status} (message ${index + 1} of ${messages.length})`,
        );
      }
      // An unread body keeps its connection open, and a Worker may hold only six at once.
      await res.body?.cancel();
    }
  },

  async setThinking({ routingKey, thread }, credential: unknown, status: string) {
    const [chatId, messageThreadId] = thread.split(":");
    // The thread is whatever the node sent, and this one bot is in every node's chats.
    if (chatId !== routingKey) {
      throw new Error("telegram sendChatAction refused: the thread is in another chat");
    }
    if (!status) return; // nothing to cancel -- see the module doc's note on sendChatAction
    const { botToken } = credential as TelegramCredential;
    const body: Record<string, unknown> = { chat_id: routingKey, action: "typing" };
    if (messageThreadId) body.message_thread_id = Number(messageThreadId);
    const res = await callBotApi(botToken, "sendChatAction", body);
    if (!res.ok) {
      throw new Error(`telegram sendChatAction failed: http ${res.status}`);
    }
  },
};

/** Where `t.me/<bot>?start=<code>` points an operator at, for the welcome message §1 step 3
 * describes the webhook handler sending itself. */
export function telegramInstallUrl(env: Env, code: string): string | null {
  if (!env.TELEGRAM_BOT_USERNAME) return null;
  return `https://t.me/${env.TELEGRAM_BOT_USERNAME}?start=${code}`;
}

/** The "add this bot to a group" twin of {@link telegramInstallUrl} (ADI-MONO-125):
 * `?startgroup=<code>` instead of `?start=<code>` drives Telegram's own "Add to Group" picker,
 * after which Telegram delivers the exact same `/start <code>` message to the group it was added
 * to -- nothing on the webhook side changes, this is purely a second URL to offer alongside the
 * first. */
export function telegramGroupInstallUrl(env: Env, code: string): string | null {
  if (!env.TELEGRAM_BOT_USERNAME) return null;
  return `https://t.me/${env.TELEGRAM_BOT_USERNAME}?startgroup=${code}`;
}
