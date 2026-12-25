import { describe, expect, test } from "bun:test";
import {
  buildChatMessage,
  deliverToChat,
  fetchAdiDestinations,
  fetchAgentChats,
  normalizeBaseUrl,
  parseFeaturedAgentId,
  resolveAdiBaseUrl,
  scopedApiUrl,
  type FetchLike,
} from "../shared/api";
import type { ElementMeta } from "../shared/types";

const SAMPLE_META: ElementMeta = {
  url: "https://example.com/pricing",
  pageTitle: "Pricing",
  selector: "main > section.hero > button#cta",
  tagLabel: "button#cta",
  width: 320,
  height: 120,
};

const SAMPLE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("ADI API client", () => {
  test("normalizes server URLs and scopes remote fleet API paths", () => {
    expect(normalizeBaseUrl("app.adi/")).toBe("https://app.adi");
    expect(normalizeBaseUrl("http://127.0.0.1:8000///")).toBe("http://127.0.0.1:8000");
    expect(scopedApiUrl("https://app.adi", "/api/agents/runs")).toBe(
      "https://app.adi/api/agents/runs",
    );
    expect(scopedApiUrl("https://app.adi", "/api/agents/runs", "hetzner-nosh")).toBe(
      "https://app.adi/api/node/hetzner-nosh/api/agents/runs",
    );
    expect(parseFeaturedAgentId("adi-agent")).toEqual({ name: "adi-agent" });
    expect(parseFeaturedAgentId("hetzner-nosh:ihor-base")).toEqual({
      source: "hetzner-nosh",
      name: "ihor-base",
    });
  });

  test("falls back from https://app.adi to http://127.0.0.1:8000", async () => {
    const seen: string[] = [];
    const mockFetch: FetchLike = async (url) => {
      seen.push(url);
      if (url.startsWith("https://app.adi")) {
        throw new Error("TLS untrusted");
      }
      return new Response(JSON.stringify({ ok: true, version: "1.71.0" }), { status: 200 });
    };

    const resolved = await resolveAdiBaseUrl(null, mockFetch);
    expect(resolved).toBe("http://127.0.0.1:8000");
    expect(seen).toEqual(["https://app.adi/api/health", "http://127.0.0.1:8000/api/health"]);
  });

  test("always includes page URL and element selector in outgoing chat message", () => {
    expect(buildChatMessage("Fix padding", SAMPLE_META)).toBe(
      "Fix padding\n\nPage: https://example.com/pricing\nElement: `main > section.hero > button#cta` (320×120)",
    );
    expect(buildChatMessage("", SAMPLE_META)).toBe(
      "Page: https://example.com/pricing\nElement: `main > section.hero > button#cta` (320×120)",
    );
  });

  test("orders destinations like the ADI sidebar: featured_agents -> starred -> custom chats -> others", async () => {
    const mockFetch: FetchLike = async (url) => {
      if (url.endsWith("/api/user/me/config")) {
        return new Response(
          JSON.stringify({
            featured_agents: ["hetzner-nosh:ihor-base", "adi-agent"],
          }),
          { status: 200 },
        );
      }
      if (url === "https://app.adi/api/agents") {
        return new Response(
          JSON.stringify({
            agents: [
              { name: "rss-news-ranker", starred: false },
              { name: "adi-design", starred: true },
              { name: "adi-agent", display_name: "ADI Agent", starred: true },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://app.adi/api/node/hetzner-nosh/api/agents") {
        return new Response(
          JSON.stringify({
            agents: [{ name: "ihor-base", display_name: "Ihor NOSH", running: true }],
          }),
          { status: 200 },
        );
      }
      if (url === "https://app.adi/api/custom-chats") {
        return new Response(
          JSON.stringify({
            rooms: [
              {
                id: "cc-9",
                title: "Design review",
                participants: [{ label: "Ihor" }],
                updated_at: 3000,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ rooms: [] }), { status: 200 });
    };

    const res = await fetchAdiDestinations("https://app.adi", mockFetch);
    expect(res.destinations.map((d) => d.key)).toEqual([
      "agent:hetzner-nosh:ihor-base",
      "agent::adi-agent",
      "agent::adi-design",
      "custom::cc-9",
      "agent::rss-news-ranker",
    ]);
    expect(res.destinations[0].title).toBe("Ihor NOSH");
    expect(res.destinations[0].source).toBe("hetzner-nosh");
  });

  test("orders an agent's chats by running -> starred -> latest active", async () => {
    const mockFetch: FetchLike = async () =>
      new Response(
        JSON.stringify({
          runs: [
            {
              run_id: "r-old",
              title: "Old chat",
              running: false,
              starred: false,
              last_activity: 100,
            },
            {
              run_id: "r-recent",
              title: "Recent chat",
              running: false,
              starred: false,
              last_activity: 500,
            },
            {
              run_id: "r-star",
              title: "Starred chat",
              running: false,
              starred: true,
              last_activity: 200,
            },
            {
              run_id: "r-live",
              title: "Running chat",
              running: true,
              starred: false,
              last_activity: 150,
            },
            { run_id: "r-hidden", title: "Hidden", hidden: true, last_activity: 999 },
          ],
        }),
        { status: 200 },
      );

    const res = await fetchAgentChats("https://app.adi", "adi-agent", undefined, mockFetch);
    expect(res.chats.map((c) => c.runId)).toEqual(["r-live", "r-star", "r-recent", "r-old"]);
  });

  test("uploads PNG and delivers to local or remote thread, custom chat, or new agent chat", async () => {
    const calls: string[] = [];
    const mockFetch: FetchLike = async (url) => {
      calls.push(url);
      if (url.endsWith("/api/agents/attachment")) {
        return new Response(JSON.stringify({ id: "att-123" }), { status: 200 });
      }
      if (url.endsWith("/api/agents/run")) {
        return new Response(JSON.stringify({ ok: true, run_id: "run-new" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const remoteReply = await deliverToChat(
      "https://app.adi",
      {
        target: {
          key: "agent:hetzner-nosh:ihor-base:run-1",
          kind: "thread",
          title: "Fix checkout",
          subtitle: "Ihor NOSH",
          agent: "ihor-base",
          runId: "run-1",
          source: "hetzner-nosh",
        },
        imageDataUrl: SAMPLE_PNG,
        filename: "capture.png",
        note: "Check spacing",
        meta: SAMPLE_META,
      },
      mockFetch,
    );
    expect(remoteReply.chatPath).toBe("/chats/run-1?node=hetzner-nosh");

    const customResult = await deliverToChat(
      "https://app.adi",
      {
        target: {
          key: "custom::cc-9",
          kind: "custom",
          title: "Design review",
          subtitle: "Custom chat",
          roomId: "cc-9",
        },
        imageDataUrl: SAMPLE_PNG,
        filename: "capture.png",
        note: "Look at this",
        meta: SAMPLE_META,
      },
      mockFetch,
    );
    expect(customResult.chatPath).toBe("/chats/custom/cc-9");

    const newChatResult = await deliverToChat(
      "https://app.adi",
      {
        target: {
          key: "agent::adi-agent:new",
          kind: "agent",
          title: "ADI Agent",
          subtitle: "New chat",
          agent: "adi-agent",
        },
        imageDataUrl: SAMPLE_PNG,
        filename: "capture.png",
        note: "Start task",
        meta: SAMPLE_META,
      },
      mockFetch,
    );
    expect(newChatResult.chatPath).toBe("/chats/run-new");

    expect(calls).toEqual([
      "https://app.adi/api/node/hetzner-nosh/api/agents/attachment",
      "https://app.adi/api/node/hetzner-nosh/api/agents/run/reply",
      "https://app.adi/api/agents/attachment",
      "https://app.adi/api/custom-chats/message",
      "https://app.adi/api/agents/attachment",
      "https://app.adi/api/agents/run",
    ]);
  });
});
