import { describe, expect, test } from "bun:test";
import {
  buildChatMessage,
  buildTaskDetails,
  createTaskFromCapture,
  deliverToChat,
  fetchAdiDestinations,
  fetchAgentChats,
  fetchTaskCreateContext,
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

  test("formats area captures cleanly in chat messages and task details", () => {
    const areaMeta: ElementMeta = {
      url: "https://example.com/pricing",
      pageTitle: "Pricing",
      selector: "area",
      tagLabel: "area",
      kind: "area",
      width: 420,
      height: 260,
    };
    expect(buildChatMessage("Check this section", areaMeta)).toBe(
      "Check this section\n\nPage: https://example.com/pricing\nArea: 420×260",
    );
    expect(buildTaskDetails("Broken chart alignment", "att-77", areaMeta)).toBe(
      "Broken chart alignment\n\n![Captured screenshot](/api/agents/attachment/att-77)\n\nPage: https://example.com/pricing\nArea: 420×260",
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

  test("composes task details markdown with screenshot attachment, URL, and selector", () => {
    expect(buildTaskDetails("Button overlaps badge", "att-42", SAMPLE_META)).toBe(
      "Button overlaps badge\n\n![Captured screenshot](/api/agents/attachment/att-42)\n\nPage: https://example.com/pricing\nElement: `main > section.hero > button#cta` (320×120)",
    );
    expect(buildTaskDetails("", "att-42", SAMPLE_META)).toBe(
      "![Captured screenshot](/api/agents/attachment/att-42)\n\nPage: https://example.com/pricing\nElement: `main > section.hero > button#cta` (320×120)",
    );
  });

  test("loads paired machines, hierarchical active projects, and sidebar-ordered assignees", async () => {
    const mockFetch: FetchLike = async (url) => {
      if (url === "https://app.adi/api/fleet") {
        return new Response(
          JSON.stringify({
            nodes: [
              { petname: "hetzner-nosh", nickname: "NOSH", grants: ["http:app"], source: true },
              { petname: "no-app", grants: ["tcp:1234"], source: true },
              { petname: "hidden-node", grants: ["http:app"], source: false },
              { petname: "adi-demo", nickname: "ADI Demo", grants: ["http:app"], source: true },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://app.adi/api/user/me/config") {
        return new Response(
          JSON.stringify({
            featured_agents: ["hetzner-nosh:ihor-base", "adi-dev-antigravity", "adi-agent"],
          }),
          { status: 200 },
        );
      }
      if (url === "https://app.adi/api/projects") {
        return new Response(
          JSON.stringify({
            projects: [
              { id: "adi", name: "ADI", parent: null, archived_at: null },
              { id: "adi-design", name: "ADI Design", parent: "adi", archived_at: null },
              { id: "old", name: "Old Project", parent: null, archived_at: 1700000000 },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "https://app.adi/api/agents") {
        return new Response(
          JSON.stringify({
            agents: [
              { name: "zeta", starred: false },
              { name: "adi-agent", display_name: "ADI Agent", starred: true },
              { name: "adi-dev-antigravity", starred: false },
              { name: "unrunnable", runnable: false },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const ctx = await fetchTaskCreateContext("https://app.adi", undefined, mockFetch);
    expect(ctx.machines).toEqual([
      { source: "adi-demo", label: "ADI Demo" },
      { source: "hetzner-nosh", label: "NOSH" },
    ]);
    expect(ctx.projects).toEqual([
      { id: "adi", label: "ADI", pathLabel: "ADI" },
      { id: "adi-design", label: "ADI Design", pathLabel: "ADI / ADI Design" },
    ]);
    expect(ctx.assignees.map((a) => a.name)).toEqual(["adi-dev-antigravity", "adi-agent", "zeta"]);
  });

  test("uploads PNG and creates local or remote task with screenshot attached", async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const mockFetch: FetchLike = async (url, init) => {
      calls.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
      if (url.endsWith("/api/agents/attachment")) {
        return new Response(JSON.stringify({ id: "att-task-99" }), { status: 200 });
      }
      if (url.endsWith("/api/tasks/create")) {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as {
          title: string;
          project?: string;
          details?: string;
        };
        return new Response(
          JSON.stringify({
            tasks: [
              { id: "ADI-1", title: "Older task", details: "old" },
              {
                id: "ADI-42",
                title: parsed.title,
                project: parsed.project ?? null,
                details: parsed.details ?? null,
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    };

    const localTask = await createTaskFromCapture(
      "https://app.adi",
      {
        title: "Fix CTA spacing",
        details: "Too close to border",
        project: "adi",
        assignee: "adi-dev-antigravity",
        tag: "ui",
        imageDataUrl: SAMPLE_PNG,
        filename: "capture.png",
        meta: SAMPLE_META,
      },
      mockFetch,
    );

    expect(localTask).toEqual({
      taskId: "ADI-42",
      taskPath: "/tasks/ADI-42",
      taskUrl: "https://app.adi/tasks/ADI-42",
      attachmentId: "att-task-99",
      title: "Fix CTA spacing",
    });

    const createPayload = JSON.parse(calls[1].body ?? "{}") as Record<string, string>;
    expect(createPayload.title).toBe("Fix CTA spacing");
    expect(createPayload.project).toBe("adi");
    expect(createPayload.assignee).toBe("adi-dev-antigravity");
    expect(createPayload.tag).toBe("ui");
    expect(createPayload.details).toContain(
      "![Captured screenshot](/api/agents/attachment/att-task-99)",
    );
    expect(createPayload.details).toContain("Too close to border");

    const remoteTask = await createTaskFromCapture(
      "https://app.adi",
      {
        title: "Fix remote header",
        details: "",
        source: "hetzner-nosh",
        imageDataUrl: SAMPLE_PNG,
        filename: "capture.png",
        meta: SAMPLE_META,
      },
      mockFetch,
    );
    expect(remoteTask.taskPath).toBe("/tasks/ADI-42?node=hetzner-nosh");
    expect(calls.map((c) => c.url)).toEqual([
      "https://app.adi/api/agents/attachment",
      "https://app.adi/api/tasks/create",
      "https://app.adi/api/node/hetzner-nosh/api/agents/attachment",
      "https://app.adi/api/node/hetzner-nosh/api/tasks/create",
    ]);
  });
});
