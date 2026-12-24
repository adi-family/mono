import { describe, it, expect, vi, afterEach, beforeAll, beforeEach } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";

import type { NodeConnection } from "../src/do";
import { PROVIDERS } from "../src/providers";
import type { RegisterLimiter } from "../src/rate_limiter";
import { handle } from "../src/router";
import { signNodeToken } from "../src/state";
import { doId } from "../src/types";
import type { Connection } from "../src/types";
import { migrate } from "./migrate";

beforeAll(migrate);

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

interface RegisterResult {
  token: string;
  connection: string;
  link_code: string;
  install_url: string;
}

async function register(
  node: string,
  target: Record<string, unknown> = { kind: "agent", agent: "a" },
  now = NOW,
  provider = "telegram",
): Promise<RegisterResult> {
  const res = await handle(
    new Request("https://router.example/register", {
      method: "POST",
      headers: { authorization: `Bearer ${env.ROUTER_ADMIN_SECRET}` },
      body: JSON.stringify({ node, provider, target }),
    }),
    env,
    now,
  );
  expect(res.status).toBe(200);
  return res.json();
}

async function webhook(body: unknown, now = NOW): Promise<Response> {
  const res = await handle(
    new Request("https://router.example/webhook/telegram", {
      method: "POST",
      headers: { "x-telegram-bot-api-secret-token": env.TELEGRAM_SECRET_TOKEN! },
      body: JSON.stringify(body),
    }),
    env,
    now,
  );
  await res.clone().text(); // drain the body -- see do.ts's note on isolated storage
  return res;
}

async function startUpdate(chatId: number, code: string, updateId = 1): Promise<Response> {
  return webhook({
    update_id: updateId,
    message: { message_id: updateId, chat: { id: chatId }, text: `/start ${code}` },
  });
}

async function messageUpdate(chatId: number, text: string, updateId: number): Promise<Response> {
  return webhook({
    update_id: updateId,
    message: {
      message_id: updateId,
      chat: { id: chatId },
      from: { id: 1, username: "alice" },
      text,
    },
  });
}

let openSockets: WebSocket[] = [];

async function subscribe(token: string, now = NOW): Promise<WebSocket> {
  const res = await handle(
    new Request("https://router.example/subscribe", {
      headers: { authorization: `Bearer ${token}`, upgrade: "websocket", connection: "Upgrade" },
    }),
    env,
    now,
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket as WebSocket;
  ws.accept();
  openSockets.push(ws);
  return ws;
}

function nextFrame(ws: WebSocket): Promise<{ type: string; id?: string; [k: string]: unknown }> {
  return new Promise((resolve) => {
    ws.addEventListener(
      "message",
      (event) => resolve(JSON.parse(typeof event.data === "string" ? event.data : "")),
      { once: true },
    );
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const ws of openSockets) ws.close();
  openSockets = [];
});

describe("link-code flow", () => {
  it("links a chat, records the routing key, and sends a welcome message", async () => {
    const node = `node-link-${Math.random()}`;
    const { link_code, connection } = await register(node);

    const res = await startUpdate(4242, link_code, 1);
    expect(res.status).toBe(200);

    // The welcome message went out through the adapter's send -- i.e. through Telegram's own
    // sendMessage, with this deployment's bot token, not anything the test faked directly.
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bottest-bot-token/sendMessage",
      expect.anything(),
    );

    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "4242")
      .first<{ node_id: string }>();
    expect(row?.node_id).toBe(node);
    void connection;
  });

  it("spends the link code on use -- its D1 row is gone afterwards", async () => {
    const { link_code } = await register(`node-spent-${Math.random()}`);
    const pending = () =>
      env.ROUTING_KEYS.prepare("SELECT 1 FROM link_codes WHERE handle = ?").bind(link_code).first();
    expect(await pending()).not.toBeNull();
    await startUpdate(4244, link_code, 1);
    expect(await pending()).toBeNull();
  });

  it("rejects a forged link code -- the webhook still 200s, but nothing links", async () => {
    fetchMock.mockClear();
    const res = await startUpdate(4243, "forged-code", 1);
    expect(res.status).toBe(200);
    // ...and the chat is told why, rather than met with silence.
    const sent = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/sendMessage"));
    expect(JSON.parse(String((sent?.[1] as RequestInit).body)).text).toMatch(
      /expired or was already used/,
    );
    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "4243")
      .first();
    expect(row).toBeNull();
  });

  it("takes a code that was mistyped at first and corrected by an edit", async () => {
    const node = `node-edited-code-${Math.random()}`;
    const { link_code } = await register(node);
    await startUpdate(4245, `${link_code}x`, 1);
    await webhook({
      update_id: 2,
      edited_message: { message_id: 1, chat: { id: 4245 }, text: `/start ${link_code}` },
    });

    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "4245")
      .first<{ node_id: string }>();
    expect(row?.node_id).toBe(node);
  });

  it("refuses to relink an already-linked connection (replay safety)", async () => {
    const node = `node-replay-${Math.random()}`;
    const { link_code } = await register(node);
    await startUpdate(5000, link_code, 1);
    fetchMock.mockClear();

    // Replaying the same code against a *different* chat must not move the binding.
    await startUpdate(6000, link_code, 2);
    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "6000")
      .first();
    expect(row).toBeNull();
  });
});

describe("first install wins (ADI-MONO-125)", () => {
  it("refuses a second node's /start for a chat another node already linked, and says why", async () => {
    const firstNode = `node-steal-first-${Math.random()}`;
    const { link_code: firstCode } = await register(firstNode);
    await startUpdate(20_000, firstCode, 1);

    const secondNode = `node-steal-second-${Math.random()}`;
    const { link_code: secondCode } = await register(secondNode);
    fetchMock.mockClear();
    const res = await startUpdate(20_000, secondCode, 2);
    expect(res.status).toBe(200);

    const sent = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/sendMessage"));
    expect(JSON.parse(String((sent?.[1] as RequestInit).body)).text).toMatch(
      /already connected to another ADI/,
    );
    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "20000")
      .first<{ node_id: string }>();
    expect(row?.node_id).toBe(firstNode);
  });

  it("lets the same node relink a chat it already owns, without a /disconnect first", async () => {
    const node = `node-relink-same-${Math.random()}`;
    const first = await register(node);
    await startUpdate(21_000, first.link_code, 1);

    // A second connection on the *same* node, linked against the *same* chat -- no disconnect
    // in between.
    const second = await register(node);
    const res = await startUpdate(21_000, second.link_code, 2);
    expect(res.status).toBe(200);

    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "21000")
      .first<{ node_id: string }>();
    expect(row?.node_id).toBe(node);

    // The first connection is cleanly released, not left behind as a ghost still claiming
    // `linked: true` for a routing key that no longer reaches it.
    const sendRes = await handle(
      new Request("https://router.example/send", {
        method: "POST",
        headers: { authorization: `Bearer ${first.token}` },
        body: JSON.stringify({ connection: first.connection, text: "hi" }),
      }),
      env,
      NOW,
    );
    expect(sendRes.status).toBe(404); // unlinked, not a steal victim
  });

  it("lets a chat be relinked to a different node after a /disconnect", async () => {
    const firstNode = `node-disconnect-relink-first-${Math.random()}`;
    const first = await register(firstNode);
    await startUpdate(22_000, first.link_code, 1);

    const disconnectRes = await handle(
      new Request("https://router.example/disconnect", {
        method: "POST",
        headers: { authorization: `Bearer ${first.token}` },
        body: JSON.stringify({ connection: first.connection }),
      }),
      env,
      NOW,
    );
    expect(disconnectRes.status).toBe(200);

    const secondNode = `node-disconnect-relink-second-${Math.random()}`;
    const second = await register(secondNode);
    const res = await startUpdate(22_000, second.link_code, 2);
    expect(res.status).toBe(200);

    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "22000")
      .first<{ node_id: string }>();
    expect(row?.node_id).toBe(secondNode);
  });
});

describe("Telegram 'Add to a group' (ADI-MONO-125)", () => {
  it("links from /start@<bot> <code>, the form Telegram sends in a group", async () => {
    const node = `node-group-${Math.random()}`;
    const { link_code } = await register(node);

    const res = await webhook({
      update_id: 1,
      message: { message_id: 1, chat: { id: 23_000 }, text: `/start@TestAdiBot ${link_code}` },
    });
    expect(res.status).toBe(200);

    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "23000")
      .first<{ node_id: string }>();
    expect(row?.node_id).toBe(node);
  });

  it("answers a code in the topic it was sent in, whatever comes of it", async () => {
    const id = -1_023_001;
    const start = (code: string, updateId: number) =>
      webhook({
        update_id: updateId,
        message: {
          message_id: updateId,
          message_thread_id: 7,
          chat: { id, is_forum: true },
          text: `/start@TestAdiBot ${code}`,
        },
      });
    const first = await register(`node-topic-link-${Math.random()}`);
    const second = await register(`node-topic-steal-${Math.random()}`);

    await start(first.link_code, 1);
    await start(first.link_code, 2);
    await start(second.link_code, 3);

    const sent = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse((init as RequestInit).body as string),
    );
    const inTopic = { chat_id: String(id), message_thread_id: 7 };
    expect(sent).toEqual([
      { ...inTopic, text: expect.stringMatching(/^Linked/) },
      { ...inTopic, text: expect.stringMatching(/expired or was already used/) },
      { ...inTopic, text: expect.stringMatching(/already connected to another ADI/) },
    ]);
  });
});

describe("routing", () => {
  it("delivers an ordinary message for a linked chat to the node over its socket", async () => {
    const node = `node-route-${Math.random()}`;
    const { token, link_code } = await register(node);
    await startUpdate(7000, link_code, 1);

    const ws = await subscribe(token);
    const pending = nextFrame(ws); // the "linked" frame, queued at link time
    const linkedFrame = await pending;
    expect(linkedFrame).toMatchObject({
      type: "linked",
      provider: "telegram",
      routing_key: "7000",
    });

    const next = nextFrame(ws);
    const res = await messageUpdate(7000, "hello agent", 2);
    expect(res.status).toBe(200);

    const frame = await next;
    expect(frame.type).toBe("event");
    expect((frame.message as { text: string; provider: string }).text).toBe("hello agent");
    expect((frame.message as { provider: string }).provider).toBe("telegram");
  });

  it("gives the node a message once, and not again when it is edited", async () => {
    const { token, link_code } = await register(`node-edit-${Math.random()}`);
    await startUpdate(7001, link_code, 1);
    await messageUpdate(7001, "is the bild green?", 2);
    const edit = await webhook({
      update_id: 3,
      edited_message: {
        message_id: 2,
        chat: { id: 7001 },
        from: { id: 1, username: "alice" },
        text: "is the build green?",
      },
    });
    expect(edit.status).toBe(200);
    await messageUpdate(7001, "and the tests?", 4);

    const ws = await subscribe(token);
    expect((await nextFrame(ws)).type).toBe("linked");
    // Queued in the order they came, so an edit that was kept would be between these two.
    for (const text of ["is the bild green?", "and the tests?"]) {
      expect((await nextFrame(ws)).message).toMatchObject({ text });
    }
  });

  it("gives the node a Slack mention once, and not again when it is edited", async () => {
    const team = `T-EDIT-${Math.random()}`;
    const node = `node-slack-edit-${Math.random()}`;
    const { token, link_code } = await register(node, undefined, NOW, "slack");
    fetchMock.mockImplementation(async () =>
      Response.json({ ok: true, access_token: "xoxb-edit", team: { id: team } }),
    );
    const link = `https://router.example/link/slack?code=c&state=${link_code}`;
    expect((await handle(new Request(link), env, NOW)).status).toBe(200);

    // The edit has the `ts` of the message it changes, but an `event_id` of its own.
    const first = { type: "app_mention", user: "U1", channel: "C1", ts: "1700000000.000100" };
    const edited = { user: "U1", ts: "1700000003.000000" };
    const events = [
      { ...first, text: "<@B1> is the bild green?" },
      { ...first, text: "<@B1> is the build green?", edited },
      { ...first, text: "<@B1> and the tests?", ts: "1700000009.000200" },
    ];
    for (const [i, event] of events.entries()) {
      const callback = { type: "event_callback", event_id: `Ev-edit-${i}`, team_id: team, event };
      expect((await slackWebhook(callback)).status).toBe(200);
    }

    const ws = await subscribe(token);
    expect((await nextFrame(ws)).type).toBe("linked");
    for (const text of ["<@B1> is the bild green?", "<@B1> and the tests?"]) {
      expect((await nextFrame(ws)).message).toMatchObject({ text });
    }
  });
});

/** The supergroup has an id of its own. Telegram names both ids twice: in the last message of the old
 * group and in the first of the new one. */
describe("a Telegram group that becomes a supergroup", () => {
  type Side = "old" | "new";

  let groups = 50_000;
  /** A group that no other test has, and the id it gets as a supergroup. */
  function newGroup(): { group: number; supergroup: number } {
    const id = ++groups;
    return { group: -id, supergroup: -1_000_000_000_000 - id };
  }

  function upgraded(ids: { group: number; supergroup: number }, side: Side): Promise<Response> {
    const { group, supergroup } = ids;
    const content =
      side === "old"
        ? { chat: { id: group }, migrate_to_chat_id: supergroup }
        : { chat: { id: supergroup }, migrate_from_chat_id: group };
    return webhook({ update_id: 10, message: { message_id: 10, from: { id: 1 }, ...content } });
  }

  async function linkedTo(chatId: number, node = `node-supergroup-${Math.random()}`) {
    const registered = await register(node);
    await startUpdate(chatId, registered.link_code);
    fetchMock.mockClear();
    return { node, ...registered };
  }

  async function ownerOf(chatId: number): Promise<string | null> {
    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", String(chatId))
      .first<{ node_id: string }>();
    return row?.node_id ?? null;
  }

  async function post(path: string, token: string, body: unknown): Promise<Response> {
    const request = new Request(`https://router.example${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const res = await handle(request, env, NOW);
    await res.clone().text();
    return res;
  }

  /** Telegram, where the group is a supergroup already. */
  function upgradedAtTelegram({ group, supergroup }: { group: number; supergroup: number }): void {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      const { chat_id } = JSON.parse(init?.body as string);
      if (chat_id !== String(group)) return Response.json({ ok: true });
      return Response.json(
        {
          ok: false,
          error_code: 400,
          description: "Bad Request: group chat was upgraded to a supergroup chat",
          parameters: { migrate_to_chat_id: supergroup },
        },
        { status: 400 },
      );
    });
  }

  function sent(): Array<{ chat_id: string; text: string }> {
    return fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string));
  }

  /** The texts of the messages that wait for the node. */
  async function queuedFor(token: string, count: number): Promise<unknown[]> {
    const ws = await subscribe(token);
    expect((await nextFrame(ws)).type).toBe("linked");
    const messages: unknown[] = [];
    while (messages.length < count) {
      const { type, message } = await nextFrame(ws);
      expect(type).toBe("event");
      messages.push(message);
    }
    return messages;
  }

  it.each<[string, Side[]]>([
    ["in both, the old one first", ["old", "new"]],
    ["in both, the new one first", ["new", "old"]],
    ["twice in both", ["new", "old", "old", "new"]],
    ["in the old one alone", ["old"]],
    ["in the new one alone", ["new"]],
  ])("stays connected when Telegram says so %s", async (_, sides) => {
    const ids = newGroup();
    const { group, supergroup } = ids;
    const { node, token, connection } = await linkedTo(group);
    await messageUpdate(group, "before", 2);
    for (const side of sides) expect((await upgraded(ids, side)).status).toBe(200);
    await messageUpdate(supergroup, "after", 12);

    expect([await ownerOf(group), await ownerOf(supergroup)]).toEqual([null, node]);
    // Not a second "linked" frame between the two: that one has a node forget the chat's owner.
    expect(await queuedFor(token, 2)).toMatchObject([
      { connection, thread: String(group), text: "before" },
      { connection, thread: String(supergroup), text: "after" },
    ]);

    // Both are answered in the supergroup: the old one is closed.
    for (const thread of [group, supergroup]) {
      const answer = { connection, thread: String(thread), text: "hi" };
      expect((await post("/send", token, answer)).status).toBe(200);
    }
    const inSupergroup = { chat_id: String(supergroup), text: "hi" };
    expect(sent()).toEqual([inSupergroup, inSupergroup]);

    expect((await post("/disconnect", token, { connection })).status).toBe(200);
    expect(await ownerOf(supergroup)).toBeNull();
  });

  it("stays connected when both messages come at the same moment", async () => {
    const ids = newGroup();
    const { node, token } = await linkedTo(ids.group);
    await Promise.all([upgraded(ids, "old"), upgraded(ids, "new")]);
    expect([await ownerOf(ids.group), await ownerOf(ids.supergroup)]).toEqual([null, node]);
    await messageUpdate(ids.supergroup, "after", 12);
    expect(await queuedFor(token, 1)).toMatchObject([{ text: "after" }]);
  });

  it("delivers an answer that Telegram refuses under the old id, and the next question", async () => {
    const ids = newGroup();
    const { token, connection } = await linkedTo(ids.group);
    upgradedAtTelegram(ids);

    const answer = { connection, thread: String(ids.group), text: "hi" };
    expect((await post("/send", token, answer)).status).toBe(200);
    expect(sent().map(({ chat_id }) => chat_id)).toEqual(
      [ids.group, ids.supergroup].map((id) => String(id)),
    );

    // Neither of Telegram's two messages about it has come.
    await messageUpdate(ids.supergroup, "after", 12);
    expect(await queuedFor(token, 1)).toMatchObject([{ text: "after" }]);
  });

  it("does not take a supergroup that somebody else has linked already", async () => {
    const ids = newGroup();
    const first = await linkedTo(ids.group);
    const second = await linkedTo(ids.supergroup);
    for (const side of ["old", "new"] as const) await upgraded(ids, side);
    await messageUpdate(ids.supergroup, "for the second", 12);

    const owners = [await ownerOf(ids.group), await ownerOf(ids.supergroup)];
    expect(owners).toEqual([first.node, second.node]);
    expect(await queuedFor(second.token, 1)).toMatchObject([{ connection: second.connection }]);

    // Nor does an answer of the first get there.
    upgradedAtTelegram(ids);
    const { token, connection } = first;
    const refused = await post("/send", token, { connection, text: "hi" });
    expect(refused.status).toBe(502);
    expect(await refused.text()).toContain("another ADI");
    expect(sent().map(({ chat_id }) => chat_id)).toEqual([String(ids.group)]);
  });

  it("answers in a supergroup that the same node has linked anew", async () => {
    const ids = newGroup();
    const first = await linkedTo(ids.group);
    const second = await linkedTo(ids.supergroup, first.node);
    await upgraded(ids, "new");
    upgradedAtTelegram(ids);

    const { token, connection } = first;
    expect((await post("/send", token, { connection, text: "hi" })).status).toBe(200);
    expect(sent().at(-1)).toEqual({ chat_id: String(ids.supergroup), text: "hi" });

    await messageUpdate(ids.supergroup, "after", 12);
    const ws = await subscribe(token);
    for (const id of [first.connection, second.connection]) {
      expect(await nextFrame(ws)).toMatchObject({ type: "linked", connection: id });
    }
    expect((await nextFrame(ws)).message).toMatchObject({ connection: second.connection });
  });

  it("links nothing for a group that nobody has linked", async () => {
    const ids = newGroup();
    for (const side of ["old", "new"] as const) {
      expect((await upgraded(ids, side)).status).toBe(200);
    }
    expect([await ownerOf(ids.group), await ownerOf(ids.supergroup)]).toEqual([null, null]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("finishes the move when the message is delivered again after a failure half-way", async () => {
    const ids = newGroup();
    const { node, token } = await linkedTo(ids.group);
    const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, node, "telegram"));
    await runInDurableObject(stub, (object: NodeConnection) => {
      object.fetch = async () => {
        Reflect.deleteProperty(object, "fetch"); // the next call gets through
        return new Response("not found", { status: 404 });
      };
    });

    // Telegram repeats whatever is not answered with a 200.
    await expect(upgraded(ids, "old")).rejects.toThrow();
    expect((await upgraded(ids, "old")).status).toBe(200);
    await messageUpdate(ids.supergroup, "after", 12);
    expect(await queuedFor(token, 1)).toMatchObject([{ text: "after" }]);
  });

  it("leaves the supergroup to others when the group is disconnected at that moment", async () => {
    const ids = newGroup();
    const { node, connection } = await linkedTo(ids.group);
    // The first half of a /disconnect: the row in D1 is only deleted once this has answered.
    const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, node, "telegram"));
    const half = await stub.fetch("https://do/internal/disconnect", {
      method: "POST",
      body: JSON.stringify({ connection }),
    });
    expect(await half.json()).toMatchObject({ routing_key: String(ids.group) });

    await upgraded(ids, "old");
    const other = await linkedTo(ids.supergroup);
    expect(await ownerOf(ids.supergroup)).toBe(other.node);
  });

  it("does not move for what somebody writes or quotes", async () => {
    const { group } = newGroup();
    const { node } = await linkedTo(group);
    // Nobody has linked this one, so nothing but where the ids are read from protects the group.
    const chat = { id: newGroup().supergroup };
    for (const claim of [
      { chat, migrate_from_chat_id: group },
      { chat: { id: group }, migrate_to_chat_id: chat.id },
    ]) {
      const quoted = { message_id: 1, ...claim };
      for (const content of [
        { text: JSON.stringify(claim) },
        { text: "hi", reply_to_message: quoted },
        { text: "hi", external_reply: quoted },
        { pinned_message: quoted },
        { rich_message: { blocks: [{ type: "paragraph", text: "hi", ...claim }], ...claim } },
        { caption: "hi", document: { file_id: "f", ...claim } },
      ]) {
        const message = { message_id: 2, chat, from: { id: 2 }, ...content };
        expect((await webhook({ update_id: 13, message })).status).toBe(200);
      }
    }
    expect([await ownerOf(group), await ownerOf(chat.id)]).toEqual([node, null]);
  });
});

async function signedSlackRequest(bodyObj: unknown, now = NOW): Promise<Request> {
  const body = JSON.stringify(bodyObj);
  const timestamp = String(Math.floor(now / 1000));
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(env.SLACK_SIGNING_SECRET!),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`v0:${timestamp}:${body}`));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return new Request("https://router.example/webhook/slack", {
    method: "POST",
    headers: { "x-slack-signature": `v0=${hex}`, "x-slack-request-timestamp": timestamp },
    body,
  });
}

async function slackWebhook(bodyObj: unknown, now = NOW): Promise<Response> {
  const res = await handle(await signedSlackRequest(bodyObj, now), env, now);
  await res.clone().text(); // drain the body -- see do.ts's note on isolated storage
  return res;
}

describe("Slack sender name resolution", () => {
  it("resolves a sender's display name through users.info before delivering the event", async () => {
    const node = `node-slack-sender-${Math.random()}`;
    const { token, link_code } = await register(node, { kind: "agent", agent: "a" }, NOW, "slack");

    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ ok: true, access_token: "xoxb-sender-test", team: { id: "T-SENDER" } }),
          {
            status: 200,
          },
        ),
    );
    const linkRes = await handle(
      new Request(
        `https://router.example/link/slack?code=oauth-code&state=${encodeURIComponent(link_code)}`,
      ),
      env,
      NOW,
    );
    expect(linkRes.status).toBe(200);

    const ws = await subscribe(token);
    await nextFrame(ws); // the "linked" frame, queued at link time

    fetchMock.mockImplementation(async (url: string) =>
      String(url).startsWith("https://slack.com/api/users.info")
        ? new Response(
            JSON.stringify({ ok: true, user: { profile: { display_name: "Resolved Name" } } }),
            {
              status: 200,
            },
          )
        : new Response("{}", { status: 200 }),
    );

    const next = nextFrame(ws);
    const res = await slackWebhook({
      type: "event_callback",
      event_id: "Ev-sender-1",
      team_id: "T-SENDER",
      event: { type: "app_mention", user: "U-RAW", text: "hi", channel: "C1" },
    });
    expect(res.status).toBe(200);

    const frame = await next;
    expect((frame.message as { sender: { id: string; name: string } }).sender).toEqual({
      id: "U-RAW",
      name: "Resolved Name",
    });
  });

  it("falls back to the raw sender id when users.info fails -- never drops the event over it", async () => {
    const node = `node-slack-sender-fail-${Math.random()}`;
    const { token, link_code } = await register(node, { kind: "agent", agent: "a" }, NOW, "slack");

    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            access_token: "xoxb-sender-fail",
            team: { id: "T-SENDER-FAIL" },
          }),
          {
            status: 200,
          },
        ),
    );
    await handle(
      new Request(
        `https://router.example/link/slack?code=oauth-code&state=${encodeURIComponent(link_code)}`,
      ),
      env,
      NOW,
    );

    const ws = await subscribe(token);
    await nextFrame(ws); // the "linked" frame

    fetchMock.mockImplementation(async (url: string) =>
      String(url).startsWith("https://slack.com/api/users.info")
        ? new Response(JSON.stringify({ ok: false, error: "user_not_found" }), { status: 200 })
        : new Response("{}", { status: 200 }),
    );

    const next = nextFrame(ws);
    const res = await slackWebhook({
      type: "event_callback",
      event_id: "Ev-sender-2",
      team_id: "T-SENDER-FAIL",
      event: { type: "app_mention", user: "U-RAW-2", text: "hi", channel: "C1" },
    });
    expect(res.status).toBe(200);

    const frame = await next;
    expect((frame.message as { sender: { id: string; name: string } }).sender).toEqual({
      id: "U-RAW-2",
      name: "U-RAW-2",
    });
  });
});

describe("offline queueing and redelivery", () => {
  it("queues events while offline, delivers them on connect, and redelivers an unacked one on reconnect", async () => {
    const node = `node-offline-${Math.random()}`;
    const { token, link_code } = await register(node);
    await startUpdate(8000, link_code, 1);

    // Two messages arrive with nobody subscribed.
    await messageUpdate(8000, "first", 2);
    await messageUpdate(8000, "second", 3);

    const ws1 = await subscribe(token);
    const linked = await nextFrame(ws1); // flushed first, queued at link time
    expect(linked.type).toBe("linked");
    const first = await nextFrame(ws1);
    const second = await nextFrame(ws1);
    expect((first.message as { text: string }).text).toBe("first");
    expect((second.message as { text: string }).text).toBe("second");

    // Ack only the first message, then "disconnect" (simulated by simply not reading from
    // ws1 again -- see do.ts: a fresh /subscribe just replaces the attached socket).
    ws1.send(JSON.stringify({ type: "ack", id: first.id }));
    await sleep(50);

    const ws2 = await subscribe(token);
    const redelivered = await nextFrame(ws2);
    // The acked "first" is gone; the unacked "second" comes back on reconnect.
    expect((redelivered.message as { text: string }).text).toBe("second");
  });
});

describe("POST /disconnect", () => {
  it("drops the connection and the D1 routing row, and revokes the token once it was the last connection", async () => {
    const node = `node-disconnect-ok-${Math.random()}`;
    const { token, connection, link_code } = await register(node);
    await startUpdate(10_000, link_code, 1);

    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "10000")
      .first();
    expect(row).not.toBeNull();

    const res = await handle(
      new Request("https://router.example/disconnect", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ connection }),
      }),
      env,
      NOW,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revoked: true });

    const rowAfter = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "10000")
      .first();
    expect(rowAfter).toBeNull();

    // The connection is gone -- a /send against it 404s, same as "never linked".
    const sendRes = await handle(
      new Request("https://router.example/send", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ connection, text: "hi" }),
      }),
      env,
      NOW,
    );
    expect(sendRes.status).toBe(401); // the token itself was revoked, caught before the connection lookup
  });

  it("keeps the token alive when another connection on the same (node, provider) still uses it", async () => {
    const node = `node-disconnect-shared-${Math.random()}`;
    const first = await register(node);
    const second = await register(node);
    expect(second.token).toBe(first.token);

    const res = await handle(
      new Request("https://router.example/disconnect", {
        method: "POST",
        headers: { authorization: `Bearer ${first.token}` },
        body: JSON.stringify({ connection: first.connection }),
      }),
      env,
      NOW,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revoked: false });

    // The token still works, e.g. against the surviving connection.
    const checkRes = await handle(
      new Request("https://router.example/send", {
        method: "POST",
        headers: { authorization: `Bearer ${first.token}` },
        body: JSON.stringify({ connection: second.connection, text: "hi" }),
      }),
      env,
      NOW,
    );
    expect(checkRes.status).toBe(404); // unlinked, not 401 -- the token itself is still valid
  });

  it("a revoked token can't act on a connection registered after it", async () => {
    const node = `node-disconnect-revoked-${Math.random()}`;
    const first = await register(node);
    await handle(
      new Request("https://router.example/disconnect", {
        method: "POST",
        headers: { authorization: `Bearer ${first.token}` },
        body: JSON.stringify({ connection: first.connection }),
      }),
      env,
      NOW,
    );

    // A fresh token was minted once the old one was revoked -- a later `now` so its signed
    // payload (node/provider/epoch/t) actually differs from the revoked one's, not just its
    // storage state (signing is a pure function of the payload, so an identical payload at the
    // same instant would otherwise re-mint byte-for-byte the same token).
    const second = await register(node, { kind: "agent", agent: "a" }, NOW + 5000);
    expect(second.token).not.toBe(first.token);

    const res = await handle(
      new Request("https://router.example/disconnect", {
        method: "POST",
        headers: { authorization: `Bearer ${first.token}` },
        body: JSON.stringify({ connection: second.connection }),
      }),
      env,
      NOW,
    );
    expect(res.status).toBe(401);
  });
});

describe("connections that nobody linked", () => {
  /** Register as any node does, without the admin bearer, which would skip the limit. Each call has
   * an address of its own, to stay clear of the limit per address. */
  function attempt(node: string, now: number): Promise<Response> {
    const target = { kind: "agent", agent: "a" };
    const request = new Request("https://router.example/register", {
      method: "POST",
      headers: { "cf-connecting-ip": `ip-${Math.random()}` },
      body: JSON.stringify({ node, provider: "telegram", target }),
    });
    return handle(request, env, now);
  }

  /** As many as a node may have pending, and the link code of the last. */
  async function twentyAttempts(): Promise<{ node: string; link_code: string }> {
    const node = `node-given-up-${Math.random()}`;
    let link_code = "";
    for (let i = 0; i < 20; i++) {
      const res = await attempt(node, NOW);
      expect(res.status).toBe(200);
      ({ link_code } = (await res.json()) as RegisterResult);
    }
    return { node, link_code };
  }

  it("count against the limit for a day", async () => {
    const { node } = await twentyAttempts();
    expect((await attempt(node, NOW + DAY - 1000)).status).toBe(429);
    expect((await attempt(node, NOW + DAY)).status).toBe(200);
  });

  it("make room for another once one of them is linked", async () => {
    const { node, link_code } = await twentyAttempts();
    expect((await attempt(node, NOW)).status).toBe(429);
    await startUpdate(24_000, link_code);
    expect((await attempt(node, NOW)).status).toBe(200);
  });

  it("do not count if they are from before their time was recorded", async () => {
    const { node } = await twentyAttempts();
    const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, node, "telegram"));
    await runInDurableObject(stub, async (_object, { storage }) => {
      const stored = await storage.list<Connection>({ prefix: "conn:" });
      for (const [key, { created_at: _, ...old }] of stored) await storage.put(key, old);
    });
    expect((await attempt(node, NOW)).status).toBe(200);
  });

  it("keep the node's token good until the node disconnects them", async () => {
    const node = `node-given-up-${Math.random()}`;
    const givenUp = (await (await attempt(node, NOW)).json()) as RegisterResult;
    const later = NOW + 2 * DAY;
    const { token, connection } = (await (await attempt(node, later)).json()) as RegisterResult;

    const disconnect = async (id: string): Promise<unknown> => {
      const request = new Request("https://router.example/disconnect", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ connection: id }),
      });
      return (await handle(request, env, later)).json();
    };
    expect(await disconnect(connection)).toEqual({ ok: true, revoked: false });
    expect(await disconnect(givenUp.connection)).toEqual({ ok: true, revoked: true });
  });
});

describe("node token renewal", () => {
  function post(path: string, token: string, body: unknown, now: number): Promise<Response> {
    return handle(
      new Request(`https://router.example${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      }),
      env,
      now,
    );
  }

  async function sendStatus(token: string, connection: string, now: number): Promise<number> {
    return (await post("/send", token, { connection, text: "hi" }, now)).status;
  }

  async function refresh(token: string, now: number): Promise<string> {
    const res = await post("/token/refresh", token, {}, now);
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }

  /** A node registered at `NOW`, with `chatId` linked to its one connection. */
  async function linkedNode(chatId: number): Promise<RegisterResult & { node: string }> {
    const node = `node-renewal-${Math.random()}`;
    const registered = await register(node);
    await startUpdate(chatId, registered.link_code);
    return { node, ...registered };
  }

  it("registering again after the token expired hands back one that subscribes and sends", async () => {
    const { node, token, connection } = await linkedNode(30_000);
    const late = NOW + 401 * DAY;
    expect(await sendStatus(token, connection, late)).toBe(401);

    const again = await register(node, undefined, late);
    await subscribe(again.token, late);
    // One token per (node, provider): the chat linked under the expired one is reachable again.
    expect(await sendStatus(again.token, connection, late)).toBe(200);
  });

  it("/register re-signs a token past half its life, and the one in use lives out its own", async () => {
    const { node, token, connection } = await linkedNode(30_001);
    expect((await register(node, undefined, NOW + 199 * DAY)).token).toBe(token);

    const half = NOW + 201 * DAY;
    const { token: renewed } = await register(node, undefined, half);
    expect(renewed).not.toBe(token);
    expect(await sendStatus(token, connection, half)).toBe(200);
    expect(await sendStatus(renewed, connection, half)).toBe(200);
    // The node's client keeps the token it was started with, and reconnects with it.
    await subscribe(token, half);

    const late = NOW + 401 * DAY;
    expect(await sendStatus(token, connection, late)).toBe(401);
    expect(await sendStatus(renewed, connection, late)).toBe(200);
  });

  it("/token/refresh renews without registering again", async () => {
    const { token, connection } = await linkedNode(30_002);
    expect(await refresh(token, NOW + 199 * DAY)).toBe(token);

    const half = NOW + 201 * DAY;
    const renewed = await refresh(token, half);
    expect(renewed).not.toBe(token);
    expect(await sendStatus(token, connection, half)).toBe(200);
    // A node that lost that answer asks again with the token it still has.
    expect(await refresh(token, half + DAY)).toBe(renewed);
    expect(await sendStatus(renewed, connection, NOW + 401 * DAY)).toBe(200);
  });

  it("/token/refresh refuses an expired token", async () => {
    const { token } = await linkedNode(30_003);
    expect((await post("/token/refresh", token, {}, NOW + 401 * DAY)).status).toBe(401);
  });

  it("/token/refresh neither renews a revoked token nor gives away the one minted after it", async () => {
    const { node, token, connection } = await linkedNode(30_004);
    const half = NOW + 201 * DAY;
    expect((await post("/disconnect", token, { connection }, half)).status).toBe(200);
    expect((await post("/token/refresh", token, {}, half)).status).toBe(401);

    const second = await register(node, undefined, half);
    expect((await post("/token/refresh", token, {}, half)).status).toBe(401);
    expect(await sendStatus(token, second.connection, half)).toBe(401);
  });

  it("a renewal racing the disconnect that revokes the token doesn't bring it back", async () => {
    const node = `node-renewal-race-${Math.random()}`;
    const { token, connection } = await register(node);
    const half = NOW + 201 * DAY;
    const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, node, "telegram"));
    const internal = (path: string, body: unknown) =>
      stub.fetch(`https://do/internal/${path}`, { method: "POST", body: JSON.stringify(body) });

    // Through the router `/disconnect` asks the object about the token first, and the renewal is over
    // by the time it revokes anything. Sent straight to the object, which is blocked while they
    // arrive, the two overlap.
    const [, refreshed, disconnected] = await Promise.all([
      runInDurableObject(stub, (_object, state) => state.blockConcurrencyWhile(() => sleep(50))),
      internal("token/refresh", { node, provider: "telegram", epoch: 1, now: half / 1000 }),
      internal("disconnect", { connection }),
    ]);
    // The renewal has to have read the token before the disconnect deleted it, or nothing was raced.
    const { token: renewed } = (await refreshed.json()) as { token: string | null };
    expect(renewed).toEqual(expect.any(String));
    expect(renewed).not.toBe(token);
    expect(await disconnected.json()).toMatchObject({ token_revoked: true });

    expect((await post("/token/refresh", token, {}, half)).status).toBe(401);
  });

  it("/disconnect takes an expired token, so its chat can still be released", async () => {
    const { token, connection } = await linkedNode(30_005);
    const res = await post("/disconnect", token, { connection }, NOW + 401 * DAY);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, revoked: true });

    const row = await env.ROUTING_KEYS.prepare(
      "SELECT node_id FROM routing_keys WHERE provider = ? AND routing_key = ?",
    )
      .bind("telegram", "30005")
      .first();
    expect(row).toBeNull();
  });

  it("/disconnect still refuses an expired token that was revoked", async () => {
    const { node, token, connection } = await linkedNode(30_006);
    await post("/disconnect", token, { connection }, NOW);

    const late = NOW + 401 * DAY;
    const second = await register(node, undefined, late);
    const res = await post("/disconnect", token, { connection: second.connection }, late);
    expect(res.status).toBe(401);
  });

  it("/register replaces a stored token signed with an earlier ROUTER_SECRET", async () => {
    const { node, connection } = await linkedNode(30_007);
    const stub = env.NODE_CONNECTION.get(doId(env.NODE_CONNECTION, node, "telegram"));
    const token = await signNodeToken(
      { node, provider: "telegram", epoch: 1, t: NOW / 1000 },
      "an-earlier-router-secret",
    );
    await runInDurableObject(stub, (_object, state) =>
      state.storage.put("token", { token, epoch: 1 }),
    );
    expect(await sendStatus(token, connection, NOW)).toBe(401);

    const again = await register(node);
    expect(await sendStatus(again.token, connection, NOW)).toBe(200);
  });
});

describe("POST /send", () => {
  it("posts the reply to telegram once the connection is linked", async () => {
    const node = `node-send-ok-${Math.random()}`;
    const { token, connection, link_code } = await register(node);
    await startUpdate(9000, link_code, 1);
    fetchMock.mockClear();

    const res = await handle(
      new Request("https://router.example/send", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ connection, text: "reply from the agent" }),
      }),
      env,
      NOW,
    );
    expect(res.status).toBe(200);
    await res.json();
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.telegram.org/bottest-bot-token/sendMessage",
      expect.objectContaining({
        body: JSON.stringify({ chat_id: "9000", text: "reply from the agent" }),
      }),
    );
  });

  it("answers a question in the telegram topic it was asked in", async () => {
    const chatId = -1_009_003;
    const { token, connection, link_code } = await register(`node-topic-${Math.random()}`);
    await startUpdate(chatId, link_code, 1);
    const ws = await subscribe(token);
    await nextFrame(ws); // the "linked" frame, queued at link time

    const next = nextFrame(ws);
    await webhook({
      update_id: 2,
      message: {
        message_id: 8,
        message_thread_id: 7,
        is_topic_message: true,
        chat: { id: chatId, is_forum: true },
        from: { id: 1, username: "alice" },
        text: "what is new?",
      },
    });
    // A node sends the thread of a message back with the answer, as it came.
    const { thread } = (await next).message as { thread: string };
    fetchMock.mockClear();
    const res = await handle(
      new Request("https://router.example/send", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ connection, thread, text: "reply from the agent" }),
      }),
      env,
      NOW,
    );
    expect(await res.json()).toEqual({ ok: true });
    const sent = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse((init as RequestInit).body as string),
    );
    expect(sent).toEqual([
      { chat_id: String(chatId), message_thread_id: 7, text: "reply from the agent" },
    ]);
  });

  it("shows typing in the connection's own chat, and refuses to in another node's", async () => {
    const { token, connection, link_code } = await register(`node-typing-${Math.random()}`);
    await startUpdate(9001, link_code, 1);
    const other = await register(`node-typing-other-${Math.random()}`);
    await startUpdate(9002, other.link_code, 2);
    fetchMock.mockClear();

    const sendStatus = async (thread: string): Promise<{ ok: boolean; answer: string }> => {
      const res = await handle(
        new Request("https://router.example/send", {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ connection, thread, status: "thinking…" }),
        }),
        env,
        NOW,
      );
      return { ok: res.ok, answer: await res.text() };
    };

    for (const thread of ["9002", "9002:7"]) {
      const { ok, answer } = await sendStatus(thread);
      expect(ok, thread).toBe(false);
      expect(answer).toContain("another chat");
    }
    expect(fetchMock).not.toHaveBeenCalled();

    expect((await sendStatus("9001")).ok).toBe(true);
    expect((await sendStatus("9001:7")).ok).toBe(true);
    const sent = fetchMock.mock.calls.map(([, init]) =>
      JSON.parse((init as RequestInit).body as string),
    );
    expect(sent).toEqual([
      { chat_id: "9001", action: "typing" },
      { chat_id: "9001", action: "typing", message_thread_id: 7 },
    ]);
  });

  it("posts to slack with the per-workspace bot token decrypted out of the connection", async () => {
    const node = `node-slack-send-${Math.random()}`;
    const registerRes = await handle(
      new Request("https://router.example/register", {
        method: "POST",
        headers: { authorization: `Bearer ${env.ROUTER_ADMIN_SECRET}` },
        body: JSON.stringify({ node, provider: "slack", target: { kind: "agent", agent: "a" } }),
      }),
      env,
      NOW,
    );
    const { token, connection, link_code } = (await registerRes.json()) as {
      token: string;
      connection: string;
      link_code: string;
    };

    // A team id unique to this test -- isolatedStorage is off for this whole suite (see
    // vitest.config.ts), so a hardcoded one shared with another test file's own Slack link would
    // collide on the D1 routing_keys row (and, since ADI-MONO-125, get refused as a steal).
    const teamId = `T-SEND-${Math.random()}`;
    fetchMock.mockImplementation(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          JSON.stringify({ ok: true, access_token: "xoxb-workspace-1", team: { id: teamId } }),
          {
            status: 200,
          },
        ),
    );
    const linkRes = await handle(
      new Request(
        `https://router.example/link/slack?code=oauth-code&state=${encodeURIComponent(link_code)}`,
      ),
      env,
      NOW,
    );
    expect(linkRes.status).toBe(200);

    fetchMock.mockClear();
    fetchMock.mockImplementation(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const sendRes = await handle(
      new Request("https://router.example/send", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ connection, text: "reply from the agent", thread: "C999" }),
      }),
      env,
      NOW,
    );
    expect(sendRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://slack.com/api/chat.postMessage",
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: "Bearer xoxb-workspace-1" }),
        body: JSON.stringify({ channel: "C999", text: "reply from the agent" }),
      }),
    );
  });
});

/** Anybody can register a node, and one Telegram bot serves everybody's chats. */
describe("credentials stay in the router", () => {
  const SLACK_BOT_TOKEN = "xoxb-for-the-router-alone";
  const SLACK_TEAM = "T-CREDENTIALS";
  const TELEGRAM_CHAT = 40_000;

  const CREDENTIALS = [
    env.TELEGRAM_BOT_TOKEN!,
    SLACK_BOT_TOKEN,
    env.TELEGRAM_SECRET_TOKEN!,
    env.SLACK_CLIENT_SECRET!,
    env.SLACK_SIGNING_SECRET!,
    env.ROUTER_SECRET,
    env.ROUTER_ADMIN_SECRET,
  ];

  interface Chat {
    /** What the router calls the service with. */
    credential: string;
    thread: string;
    link(code: string): Promise<Response>;
    /** One webhook for every kind of update the adapter forwards. */
    updates: Array<() => Promise<Response>>;
  }

  const photo = [{ file_id: "big", width: 800, height: 600 }];
  const document = { file_id: "doc", file_name: "a.pdf" };
  const files = [
    { url_private: "https://files.slack.com/a.png", name: "a.png", mimetype: "image/png" },
  ];
  const im = { channel_type: "im", user: "U1", text: "hi", channel: "D1" };

  const CHATS: Record<string, Chat> = {
    telegram: {
      credential: env.TELEGRAM_BOT_TOKEN!,
      thread: String(TELEGRAM_CHAT),
      link: (code) => startUpdate(TELEGRAM_CHAT, code),
      updates: ["message", "channel_post"].flatMap((kind) =>
        [
          { text: "hi" },
          { photo, caption: "what is this?" },
          {
            rich_message: {
              blocks: [
                { type: "heading", text: "hi" },
                { type: "photo", photo },
              ],
            },
          },
          { photo },
          { document },
        ].map(
          (content) => () =>
            webhook({
              update_id: 2,
              [kind]: { message_id: 2, chat: { id: TELEGRAM_CHAT }, ...content },
            }),
        ),
      ),
    },
    slack: {
      credential: SLACK_BOT_TOKEN,
      thread: "C1:1700000000.000100",
      link: (code) =>
        handle(new Request(`https://router.example/link/slack?code=c&state=${code}`), env, NOW),
      updates: [
        {
          type: "assistant_thread_started",
          assistant_thread: { user_id: "U1", channel_id: "D1", thread_ts: "1700000000.000100" },
        },
        { type: "message", ...im },
        { type: "message", subtype: "file_share", ...im, files },
        { type: "message", subtype: "thread_broadcast", ...im, thread_ts: "1700000000.000100" },
        { type: "app_mention", user: "U1", text: "hi", channel: "C1", files },
      ].map(
        (event) => () =>
          slackWebhook({ type: "event_callback", event_id: "Ev1", team_id: SLACK_TEAM, event }),
      ),
    },
  };

  /** The service answers with all that the router reads from either of them. It refuses and fails
   * quoting the address it was asked for: a proxy's error page does the one, and workerd, when it
   * gives up on a redirect loop, the other. */
  const answers = async () =>
    Response.json({
      ok: true,
      access_token: SLACK_BOT_TOKEN,
      team: { id: SLACK_TEAM },
      user: { profile: { display_name: "Alice" } },
      result: { file_path: "photos/big.jpg" },
    });
  const refuses = async (url: string) =>
    Response.json({ ok: false, error: `not found: ${url}` }, { status: 404 });
  const fails = async (url: string) => {
    throw new TypeError(`Too many redirects.${url}`);
  };

  /** What reached the host that `redirects` points to. */
  let elsewhere: string[] = [];

  /** The service sends every call on to another host. A stubbed `fetch` never goes there, so a Durable
   * Object plays both hosts: workerd follows a redirect from one just as it does over the network. */
  const redirects = async (url: string, init?: RequestInit) => {
    const hosts = env.REGISTER_LIMITER.get(env.REGISTER_LIMITER.idFromName("redirects"));
    await runInDurableObject(hosts, (object: RegisterLimiter) => {
      object.fetch = async (request) => {
        if (new URL(request.url).host !== "elsewhere.example") {
          return Response.redirect("https://elsewhere.example/", 307);
        }
        elsewhere.push(`${JSON.stringify([...request.headers])} ${await request.text()}`);
        return answers();
      };
    });
    return hosts.fetch(url, init);
  };

  afterEach(() => {
    vi.restoreAllMocks();
    elsewhere = [];
  });

  it.each(Object.keys(PROVIDERS))("%s: none in a message, an answer or a log", async (provider) => {
    const chat = CHATS[provider];
    expect(chat, `${provider} has no entry in CHATS`).toBeDefined();
    expect(chat.updates, `${provider} has no updates in CHATS`).not.toEqual([]);

    /** All that the router answers or sends to the node, and all that the Worker logs. */
    const seen: string[] = [];
    for (const level of ["debug", "log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...args) => {
        seen.push(...args.map((arg) => `${arg} ${JSON.stringify(arg)}`));
      });
    }
    /** An answer is always read whole: one checked for its status alone could hold anything. */
    const read = async (answer: Promise<Response>): Promise<number> => {
      const res = await answer;
      seen.push(await res.text(), ...res.headers.values());
      return res.status;
    };

    const node = `node-credentials-${Math.random()}`;
    /** A code links once, so each link takes a connection of its own. */
    const link = async (): Promise<RegisterResult> => {
      const registered = await register(node, undefined, NOW, provider);
      seen.push(JSON.stringify(registered));
      await read(chat.link(registered.link_code));
      return registered;
    };

    fetchMock.mockImplementation(answers);
    const { token, connection } = await link();
    const post = (path: string, body: unknown): Promise<number> => {
      const request = new Request(`https://router.example${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      return read(handle(request, env, NOW));
    };

    const sent: number[] = [];
    // Answering comes last: once a sender's name is known it is cached, and not asked for again.
    const services = [refuses, fails, redirects, answers];
    for (const service of services) {
      fetchMock.mockImplementation(service);
      for (const deliver of chat.updates) expect(await read(deliver())).toBe(200);
      const { thread } = chat;
      sent.push(await post("/send", { connection, thread, text: "hi" }));
      sent.push(await post("/send", { connection, thread, status: "thinking…" }));
    }
    expect(sent).toEqual([502, 502, 502, 502, 502, 502, 200, 200]);
    // Both calls that were redirected say so to the node.
    expect(seen.filter((text) => text.includes("http 307"))).toHaveLength(2);

    // Everything above was queued: a first subscribe is sent all of it, each frame once.
    const frames: string[] = [];
    const ws = await subscribe(token);
    ws.addEventListener("message", (event) => {
      frames.push(String(event.data));
    });
    const expected = 1 + services.length * chat.updates.length; // the "linked" frame, then the updates
    await vi.waitFor(() => expect(frames).toHaveLength(expected), { timeout: 4000 });
    seen.push(...frames);

    expect(await post("/token/refresh", {})).toBe(200);
    expect(await post("/disconnect", { connection })).toBe(200);

    // The page for a link that fails says why, in Slack's own words where it has any.
    for (const service of [refuses, fails, redirects]) {
      fetchMock.mockImplementation(service);
      await link();
    }

    // A credential the router never used could not have leaked either.
    expect(JSON.stringify(fetchMock.mock.calls)).toContain(chat.credential);
    expect(seen.filter((text) => CREDENTIALS.some((c) => text.includes(c)))).toEqual([]);
    expect(elsewhere).toEqual([]);
  });
});
