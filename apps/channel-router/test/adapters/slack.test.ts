import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

import {
  slackAdapter,
  slackExchangeCode,
  slackInstallUrl,
  slackRedirectUri,
} from "../../src/adapters/slack";
import type { Env } from "../../src/types";

const SECRET = "slack-signing-secret";
const NOW = 1_700_000_000; // epoch seconds -- ChannelAdapter.verify's `now` is seconds, not ms

function env(overrides: Partial<Env> = {}): Env {
  return {
    ROUTER_SECRET: "s",
    ROUTER_ADMIN_SECRET: "a",
    SLACK_CLIENT_ID: "client-id",
    SLACK_CLIENT_SECRET: "client-secret",
    SLACK_SIGNING_SECRET: SECRET,
    NODE_CONNECTION: undefined as never,
    REGISTER_LIMITER: undefined as never,
    ROUTING_KEYS: undefined as never,
    ...overrides,
  };
}

/** A correctly-signed webhook request, Slack's own documented scheme: HMAC-SHA256 of
 * `v0:<timestamp>:<raw body>` under the signing secret, hex, prefixed `v0=`. */
async function signedRequest(
  body: string,
  timestamp = String(NOW),
  secret = SECRET,
): Promise<Request> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("slack verify", () => {
  it("accepts a correctly-signed request within the freshness window", async () => {
    const req = await signedRequest('{"type":"url_verification"}');
    expect(await slackAdapter.verify(req, env(), NOW)).toBe(true);
  });

  it("rejects a tampered body -- the signature no longer matches", async () => {
    const req = await signedRequest('{"type":"url_verification"}');
    const tampered = new Request(req.url, {
      method: "POST",
      headers: req.headers,
      body: '{"type":"evil"}',
    });
    expect(await slackAdapter.verify(tampered, env(), NOW)).toBe(false);
  });

  it("rejects a missing signature or timestamp header", async () => {
    const req = new Request("https://router.example/webhook/slack", { method: "POST", body: "{}" });
    expect(await slackAdapter.verify(req, env(), NOW)).toBe(false);
  });

  it("rejects a timestamp outside the five-minute window", async () => {
    const stale = String(NOW - 301);
    const req = await signedRequest("{}", stale);
    expect(await slackAdapter.verify(req, env(), NOW)).toBe(false);
  });

  it("rejects when the deployment has no signing secret configured", async () => {
    const req = await signedRequest("{}");
    expect(await slackAdapter.verify(req, env({ SLACK_SIGNING_SECRET: undefined }), NOW)).toBe(
      false,
    );
  });

  it("leaves the body readable afterwards -- router.ts still has to parse it", async () => {
    const req = await signedRequest('{"ok":true}');
    expect(await slackAdapter.verify(req, env(), NOW)).toBe(true);
    expect(await req.json()).toEqual({ ok: true });
  });
});

describe("slack routingKey", () => {
  it("is the team id, for an event_callback", () => {
    const payload = {
      type: "event_callback",
      team_id: "T0123",
      event_id: "Ev1",
      event: { type: "app_mention" },
    };
    expect(slackAdapter.routingKey(payload)).toBe("T0123");
  });

  it("is null for url_verification -- it carries no team", () => {
    expect(slackAdapter.routingKey({ type: "url_verification", challenge: "c" })).toBeNull();
  });
});

describe("slack challengeResponse", () => {
  it("extracts the challenge from a url_verification payload", () => {
    expect(slackAdapter.challengeResponse!({ type: "url_verification", challenge: "abc123" })).toBe(
      "abc123",
    );
  });

  it("is null for an ordinary event_callback", () => {
    expect(
      slackAdapter.challengeResponse!({
        type: "event_callback",
        team_id: "T1",
        event_id: "E1",
        event: {},
      }),
    ).toBeNull();
  });

  it("is null for a non-object payload", () => {
    expect(slackAdapter.challengeResponse!(null)).toBeNull();
    expect(slackAdapter.challengeResponse!("a string")).toBeNull();
  });
});

function eventCallback(event: unknown, eventId = "Ev1", teamId = "T0123"): unknown {
  return { type: "event_callback", event_id: eventId, team_id: teamId, event };
}

const png = { url_private: "https://files.slack.com/a.png", name: "a.png", mimetype: "image/png" };

describe("slack normalize", () => {
  it("normalizes app_mention into one ChannelMessage", async () => {
    const payload = eventCallback({
      type: "app_mention",
      user: "U111",
      text: "<@U0BOT> what's the weather",
      channel: "C222",
      ts: "1700000000.000100",
    });
    const messages = await slackAdapter.normalize(payload, "conn-1");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      v: 1,
      id: "slack:Ev1",
      provider: "slack",
      connection: "conn-1",
      thread: "C222",
      sender: { id: "U111", name: "U111" },
      text: "<@U0BOT> what's the weather",
      raw_kind: "app_mention",
    });
  });

  it("normalizes message.im -- delivered as a plain message event with channel_type im", async () => {
    const payload = eventCallback({
      type: "message",
      channel_type: "im",
      user: "U111",
      text: "hello from a dm",
      channel: "D333",
      ts: "1700000000.000200",
    });
    const messages = await slackAdapter.normalize(payload, "conn-1");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      thread: "D333",
      text: "hello from a dm",
      raw_kind: "message",
    });
  });

  it("gives a threaded reply the channel:thread_ts thread key", async () => {
    const payload = eventCallback({
      type: "app_mention",
      user: "U111",
      text: "still here?",
      channel: "C222",
      thread_ts: "1699999999.000100",
    });
    const messages = await slackAdapter.normalize(payload, "conn-1");
    expect(messages[0].thread).toBe("C222:1699999999.000100");
  });

  it("normalizes assistant_thread_started with an empty text and the thread's own channel/ts", async () => {
    const payload = eventCallback({
      type: "assistant_thread_started",
      assistant_thread: { user_id: "U111", channel_id: "D444", thread_ts: "1700000000.000300" },
    });
    const messages = await slackAdapter.normalize(payload, "conn-1");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      thread: "D444:1700000000.000300",
      sender: { id: "U111", name: "U111" },
      text: "",
      raw_kind: "assistant_thread_started",
    });
  });

  it("never normalizes this bot's own message -- bot_id would otherwise loop send back into itself", async () => {
    const payload = eventCallback({
      type: "message",
      channel_type: "im",
      bot_id: "B999",
      text: "an echo of our own reply",
      channel: "D333",
    });
    expect(await slackAdapter.normalize(payload, "conn-1")).toEqual([]);
  });

  it.each([
    ["an edited direct message", { subtype: "message_changed" }],
    [
      "an edited mention",
      {
        type: "app_mention",
        channel_type: undefined,
        channel: "C222",
        ts: "1700000000.000100",
        edited: { user: "U111", ts: "1700000003.000000" },
      },
    ],
    ["a deletion", { subtype: "message_deleted" }],
    ["a join", { subtype: "channel_join" }],
    ["a file from a bot", { subtype: "file_share", bot_id: "B999", files: [png] }],
  ])("never normalizes %s", async (_, event) => {
    const payload = eventCallback({
      type: "message",
      channel_type: "im",
      user: "U111",
      text: "not said to the agent",
      channel: "D333",
      ...event,
    });
    expect(await slackAdapter.normalize(payload, "conn-1")).toEqual([]);
  });

  it("is empty for url_verification -- routingKey already returned null, but normalize is pure", async () => {
    expect(
      await slackAdapter.normalize({ type: "url_verification", challenge: "c" }, "conn-1"),
    ).toEqual([]);
  });

  it.each([
    ["words", "why does this fail?", "why does this fail?\n\n"],
    ["no words", "", ""],
  ])("normalizes a direct message with a file and %s", async (_, text, before) => {
    const payload = eventCallback({
      type: "message",
      subtype: "file_share",
      channel_type: "im",
      user: "U111",
      text,
      channel: "D333",
      files: [png],
    });
    const messages = await slackAdapter.normalize(payload, "conn-1");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      thread: "D333",
      text: `${before}[Attached: a.png. This channel cannot pass files on.]`,
      attachments: [{ kind: "image", url: "https://files.slack.com/a.png", name: "a.png" }],
    });
  });

  it("normalizes a thread reply that was also sent to the channel", async () => {
    const payload = eventCallback({
      type: "message",
      subtype: "thread_broadcast",
      channel_type: "im",
      user: "U111",
      text: "for everybody",
      channel: "D333",
      thread_ts: "1699999999.000100",
    });
    const messages = await slackAdapter.normalize(payload, "conn-1");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ thread: "D333:1699999999.000100", text: "for everybody" });
  });

  it("names every file of a mention, and links those that have an address", async () => {
    const payload = eventCallback({
      type: "app_mention",
      user: "U111",
      text: "look at these",
      channel: "C222",
      files: [png, { name: "b.pdf" }, {}],
    });
    const messages = await slackAdapter.normalize(payload, "conn-1");
    expect(messages[0].text).toBe(
      "look at these\n\n[Attached: a.png, b.pdf, file. This channel cannot pass files on.]",
    );
    expect(messages[0].attachments).toEqual([
      { kind: "image", url: "https://files.slack.com/a.png", name: "a.png" },
    ]);
  });
});

describe("slack send", () => {
  it("posts to chat.postMessage with the channel split out of the thread key", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await slackAdapter.send(
      { routingKey: "T0123", thread: "C222", text: "hi there" },
      { botToken: "xoxb-1" },
    );

    expect(fetchMock).toHaveBeenCalledOnce();
    const [calledUrl, init] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe("https://slack.com/api/chat.postMessage");
    expect((init as RequestInit).headers).toMatchObject({ authorization: "Bearer xoxb-1" });
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      channel: "C222",
      text: "hi there",
    });
  });

  it("includes thread_ts once the thread key names a Slack thread", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await slackAdapter.send(
      { routingKey: "T0123", thread: "C222:1699999999.000100", text: "still working on it" },
      { botToken: "xoxb-1" },
    );

    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      channel: "C222",
      text: "still working on it",
      thread_ts: "1699999999.000100",
    });
  });

  it("throws without a thread -- a team-wide routing key alone names no channel", async () => {
    await expect(
      slackAdapter.send({ routingKey: "T0123", text: "hi" }, { botToken: "xoxb-1" }),
    ).rejects.toThrow(/thread/);
  });

  it("throws when slack rejects the post", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error: "channel_not_found" }), { status: 200 }),
      ),
    );
    await expect(
      slackAdapter.send(
        { routingKey: "T0123", thread: "C222", text: "hi" },
        { botToken: "xoxb-1" },
      ),
    ).rejects.toThrow(/channel_not_found/);
  });
});

describe("slack setThinking", () => {
  it("posts to assistant.threads.setStatus with the channel/thread split out", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const chat = { routingKey: "T0123", thread: "C222:1699999999.000100" };
    await slackAdapter.setThinking!(chat, { botToken: "xoxb-1" }, "thinking…");

    const [calledUrl, init] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe("https://slack.com/api/assistant.threads.setStatus");
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({
      channel_id: "C222",
      thread_ts: "1699999999.000100",
      status: "thinking…",
    });
  });

  it("is a no-op for a bare channel -- there's no thread to set a status on", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const chat = { routingKey: "T0123", thread: "C222" };
    await slackAdapter.setThinking!(chat, { botToken: "xoxb-1" }, "thinking…");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("slack resolveSenderName", () => {
  it("resolves users.info's display_name", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true, user: { profile: { display_name: "Igor" } } }), {
          status: 200,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const name = await slackAdapter.resolveSenderName!("U-dname-1", { botToken: "xoxb-dname" });
    expect(name).toBe("Igor");
    const [calledUrl, init] = fetchMock.mock.calls[0];
    expect(calledUrl).toBe("https://slack.com/api/users.info?user=U-dname-1");
    expect((init as RequestInit).headers).toMatchObject({ authorization: "Bearer xoxb-dname" });
  });

  it("falls back to real_name when display_name was never set", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              user: { profile: { display_name: "", real_name: "Igor Realname" } },
            }),
            {
              status: 200,
            },
          ),
      ),
    );
    const name = await slackAdapter.resolveSenderName!("U-rname-1", { botToken: "xoxb-rname" });
    expect(name).toBe("Igor Realname");
  });

  it("is null on a slack-side error, leaving the caller's own fallback standing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error: "user_not_found" }), { status: 200 }),
      ),
    );
    expect(await slackAdapter.resolveSenderName!("U-err-1", { botToken: "xoxb-err" })).toBeNull();
  });

  it("caches a resolved name -- a second lookup for the same token+id makes no second request", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(
          JSON.stringify({ ok: true, user: { profile: { display_name: "Cached Carl" } } }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = await slackAdapter.resolveSenderName!("U-cache-1", { botToken: "xoxb-cache" });
    const second = await slackAdapter.resolveSenderName!("U-cache-1", { botToken: "xoxb-cache" });
    expect(first).toBe("Cached Carl");
    expect(second).toBe("Cached Carl");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("never shares a cached name across two different workspaces' bot tokens", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: true, user: { profile: { display_name: "Workspace A's Carl" } } }),
            {
              status: 200,
            },
          ),
      ),
    );
    await slackAdapter.resolveSenderName!("U-cross-1", { botToken: "xoxb-cross-a" });

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: true, user: { profile: { display_name: "Workspace B's Carl" } } }),
            {
              status: 200,
            },
          ),
      ),
    );
    const fromB = await slackAdapter.resolveSenderName!("U-cross-1", { botToken: "xoxb-cross-b" });
    expect(fromB).toBe("Workspace B's Carl");
  });

  describe("forgets", () => {
    const TEN_MINUTES = 10 * 60 * 1000;

    /** Each test starts an hour after the last one, when every name that is held has expired. */
    let now = Date.now();
    /** Whom Slack was asked about. It answers with the name they have at the time. */
    let asked: string[] = [];
    let currentName = "Carl";

    beforeEach(() => {
      now += 60 * 60 * 1000;
      vi.setSystemTime(now);
      asked = [];
      const usersInfo = async (url: string) => {
        asked.push(new URL(url).searchParams.get("user")!);
        return Response.json({ ok: true, user: { profile: { display_name: currentName } } });
      };
      vi.stubGlobal("fetch", vi.fn(usersInfo));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const resolve = (sender: string) =>
      slackAdapter.resolveSenderName!(sender, { botToken: "xoxb-forgets" });

    it("a name after ten minutes, so that a new one shows", async () => {
      expect(await resolve("U-renamed")).toBe("Carl");
      currentName = "Caroline";
      vi.setSystemTime(now + TEN_MINUTES - 1);
      expect(await resolve("U-renamed")).toBe("Carl");
      vi.setSystemTime(now + TEN_MINUTES);
      expect(await resolve("U-renamed")).toBe("Caroline");
    });

    it("the oldest name once there are more than a thousand", async () => {
      for (let i = 1; i <= 1000; i++) await resolve(`U-${i}`);
      asked = [];
      await resolve("U-1");
      expect(asked).toEqual([]);

      await resolve("U-1001");
      await resolve("U-2");
      await resolve("U-1");
      expect(asked).toEqual(["U-1001", "U-1"]);
    });

    it("all names that have expired as soon as it learns another", async () => {
      await resolve("U-asked-again");
      await resolve("U-gone");
      vi.setSystemTime(now + TEN_MINUTES);
      await resolve("U-asked-again");

      // Back to when neither had expired: a name that was only out of date would be used again.
      vi.setSystemTime(now);
      asked = [];
      await resolve("U-asked-again");
      await resolve("U-gone");
      expect(asked).toEqual(["U-gone"]);
    });
  });
});

describe("slack calls that the API does not answer", () => {
  const credential = { botToken: "xoxb-1" };
  const chat = { routingKey: "T0123", thread: "C222:1699999999.000100" };
  const page = (status: number) => async () => new Response("<p>not JSON</p>", { status });

  it.each<[string, () => Promise<Response>]>([
    [
      "no answer",
      async () => {
        throw new TypeError("Network connection lost.");
      },
    ],
    ["http 302", page(302)],
    ["http 503", page(503)],
  ])("fail with %s", async (error, service) => {
    vi.stubGlobal("fetch", vi.fn(service));
    const failed = (call: Promise<unknown>) => call.catch((e: unknown) => String(e));

    expect(await failed(slackAdapter.send({ ...chat, text: "hi" }, credential))).toBe(
      `Error: slack chat.postMessage failed: ${error}`,
    );
    expect(await failed(slackAdapter.setThinking!(chat, credential, "thinking…"))).toBe(
      `Error: slack assistant.threads.setStatus failed: ${error}`,
    );
    expect(await slackAdapter.resolveSenderName!("U-none-1", credential)).toBeNull();
    expect(await slackExchangeCode(env(), "code", "https://router.example/link/slack")).toEqual({
      ok: false,
      error,
    });
  });
});

describe("slackInstallUrl", () => {
  it("builds the OAuth v2 authorize URL with the link code as state", () => {
    const url = slackInstallUrl("https://router.example/register", env(), "code123");
    expect(url).not.toBeNull();
    const parsed = new URL(url!);
    expect(parsed.origin + parsed.pathname).toBe("https://slack.com/oauth/v2/authorize");
    expect(parsed.searchParams.get("client_id")).toBe("client-id");
    expect(parsed.searchParams.get("state")).toBe("code123");
    expect(parsed.searchParams.get("redirect_uri")).toBe("https://router.example/link/slack");
    expect(parsed.searchParams.get("scope")).toContain("chat:write");
  });

  it("is null without a configured client id", () => {
    expect(
      slackInstallUrl(
        "https://router.example/register",
        env({ SLACK_CLIENT_ID: undefined }),
        "code",
      ),
    ).toBeNull();
  });
});

describe("slackRedirectUri", () => {
  it("is /link/slack on the request's own origin", () => {
    expect(slackRedirectUri("https://router.example/register?x=1")).toBe(
      "https://router.example/link/slack",
    );
  });
});

describe("slackExchangeCode", () => {
  it("returns the team id and bot token on a successful exchange", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: true, access_token: "xoxb-1", team: { id: "T0123" } }),
            { status: 200 },
          ),
      ),
    );
    const result = await slackExchangeCode(
      env(),
      "oauth-code",
      "https://router.example/link/slack",
    );
    expect(result).toEqual({ ok: true, teamId: "T0123", botToken: "xoxb-1" });
  });

  it("surfaces slack's own error string on a failed exchange", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: false, error: "invalid_code" }), { status: 200 }),
      ),
    );
    const result = await slackExchangeCode(env(), "bad-code", "https://router.example/link/slack");
    expect(result).toEqual({ ok: false, error: "invalid_code" });
  });

  it("fails without client credentials configured, before even calling slack", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await slackExchangeCode(
      env({ SLACK_CLIENT_SECRET: undefined }),
      "code",
      "https://x/link/slack",
    );
    expect(result.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
