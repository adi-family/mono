import { describe, expect, test } from "bun:test";
import {
  buildChatMessage,
  deliverToChat,
  fetchAdiTargets,
  normalizeBaseUrl,
  resolveAdiBaseUrl,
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

// 1x1 PNG base64
const SAMPLE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

describe("ADI API client", () => {
  test("normalizes server URLs", () => {
    expect(normalizeBaseUrl("app.adi/")).toBe("https://app.adi");
    expect(normalizeBaseUrl("http://127.0.0.1:8000///")).toBe("http://127.0.0.1:8000");
    expect(normalizeBaseUrl("   ")).toBe("");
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

  test("builds message text with optional page context", () => {
    expect(buildChatMessage("Fix padding", true, SAMPLE_META)).toBe(
      "Fix padding\n\nPage: https://example.com/pricing\nElement: `main > section.hero > button#cta` (320×120)",
    );
    expect(buildChatMessage("Fix padding", false, SAMPLE_META)).toBe("Fix padding");
    expect(buildChatMessage("", false, SAMPLE_META)).toBe("Captured screenshot from page.");
  });

  test("aggregates threads, custom chats, and agents sorted by recency", async () => {
    const mockFetch: FetchLike = async (url) => {
      if (url.endsWith("/api/agents")) {
        return new Response(
          JSON.stringify({
            agents: [
              { name: "adi-agent", display_name: "ADI Agent", starred: true, backend: "claude" },
              { name: "hidden-bot", runnable: false },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/agents/runs/all")) {
        return new Response(
          JSON.stringify({
            agents: [
              {
                name: "adi-agent",
                runs: [
                  {
                    run_id: "run-1",
                    title: "Fix checkout button",
                    running: true,
                    last_activity: 2000,
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/custom-chats")) {
        return new Response(
          JSON.stringify({
            rooms: [
              {
                id: "cc-9",
                title: "Design review",
                participants: [{ label: "Ihor" }, { label: "ADI Agent" }],
                updated_at: 3000,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const res = await fetchAdiTargets("https://app.adi", mockFetch);
    expect(res.targets.map((t) => t.key)).toEqual([
      "custom:cc-9",
      "thread:adi-agent:run-1",
      "agent:adi-agent",
    ]);
  });

  test("uploads PNG attachment and delivers to existing thread, custom chat, or new agent chat", async () => {
    const calls: Array<{ url: string; contentType: string | null; body: unknown }> = [];
    const mockFetch: FetchLike = async (url, init) => {
      const headers = new Headers(init?.headers);
      if (url.endsWith("/api/agents/attachment")) {
        calls.push({ url, contentType: headers.get("content-type"), body: init?.body });
        return new Response(JSON.stringify({ id: "att-123" }), { status: 200 });
      }
      const parsed = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      calls.push({ url, contentType: headers.get("content-type"), body: parsed });
      if (url.endsWith("/api/agents/run")) {
        return new Response(JSON.stringify({ ok: true, run_id: "run-new" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const threadResult = await deliverToChat(
      "https://app.adi",
      {
        target: {
          key: "thread:adi-agent:run-1",
          kind: "thread",
          title: "Fix checkout",
          subtitle: "ADI Agent",
          agent: "adi-agent",
          runId: "run-1",
        },
        imageDataUrl: SAMPLE_PNG,
        filename: "capture.png",
        note: "Check spacing",
        includeContext: false,
        meta: SAMPLE_META,
      },
      mockFetch,
    );
    expect(threadResult.chatPath).toBe("/chats/run-1");
    expect(threadResult.attachmentId).toBe("att-123");

    const customResult = await deliverToChat(
      "https://app.adi",
      {
        target: {
          key: "custom:cc-9",
          kind: "custom",
          title: "Design review",
          subtitle: "Custom chat",
          roomId: "cc-9",
        },
        imageDataUrl: SAMPLE_PNG,
        filename: "capture.png",
        note: "Look at this",
        includeContext: false,
        meta: SAMPLE_META,
      },
      mockFetch,
    );
    expect(customResult.chatPath).toBe("/chats/custom/cc-9");

    const agentResult = await deliverToChat(
      "https://app.adi",
      {
        target: {
          key: "agent:adi-agent",
          kind: "agent",
          title: "ADI Agent",
          subtitle: "New chat",
          agent: "adi-agent",
        },
        imageDataUrl: SAMPLE_PNG,
        filename: "capture.png",
        note: "Start task",
        includeContext: false,
        meta: SAMPLE_META,
      },
      mockFetch,
    );
    expect(agentResult.chatPath).toBe("/chats/run-new");

    const endpoints = calls.map((c) => c.url);
    expect(endpoints).toEqual([
      "https://app.adi/api/agents/attachment",
      "https://app.adi/api/agents/run/reply",
      "https://app.adi/api/agents/attachment",
      "https://app.adi/api/custom-chats/message",
      "https://app.adi/api/agents/attachment",
      "https://app.adi/api/agents/run",
    ]);
  });
});
