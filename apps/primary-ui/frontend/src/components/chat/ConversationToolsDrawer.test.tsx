import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import type { Agent, ConversationRef } from "../../lib/app-chat/types";
import {
  ConversationToolsDrawer,
  conversationTraceHref,
  reviewerAgentOptions,
  type ConversationToolTab,
} from "./ConversationToolsDrawer";

function renderDrawer(conversation: ConversationRef, initialTab?: ConversationToolTab) {
  const queryClient = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ConversationToolsDrawer
          open
          onClose={() => {}}
          conversation={conversation}
          initialTab={initialTab}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("ConversationToolsDrawer", () => {
  it("builds trace hrefs with agent and optional node parameter", () => {
    assert.equal(
      conversationTraceHref({ agent: "adi-agent", runId: "run/42", source: "studio" }),
      "/chats/run%2F42/trace?node=studio&agent=adi-agent",
    );
    assert.equal(
      conversationTraceHref({ agent: "adi-agent", runId: "run-7" }),
      "/chats/run-7/trace?agent=adi-agent",
    );
  });

  it("includes the Execution Timeline tab in the conversation tools tablist", () => {
    const html = renderDrawer({ agent: "adi-agent", runId: "run-42", source: "studio" });
    assert.ok(html.includes('data-slot="conversation-tools-drawer"'));
    assert.ok(html.includes('data-tab="goals"'));
    assert.ok(html.includes('data-tab="review"'));
    assert.ok(html.includes('data-tab="tokens"'));
    assert.ok(html.includes('data-tab="prompt"'));
    assert.ok(html.includes('data-tab="timeline"'));
    assert.ok(html.includes('data-tab="terminal"'));
    assert.ok(html.includes('title="Execution Timeline (timings, spawns, waits, problems)"'));
    assert.ok(html.includes("max-w-lg"));
  });

  it("renders TraceTimelineView in a wide drawer when the Timeline tab is active", () => {
    const html = renderDrawer(
      { agent: "adi-agent", runId: "run-42", source: "studio" },
      "timeline",
    );
    assert.ok(html.includes('data-tab="timeline"'));
    assert.ok(html.includes('aria-selected="true"'));
    assert.ok(html.includes('data-slot="trace-timeline-view"'));
    assert.ok(html.includes("Execution Timeline"));
    assert.ok(html.includes("Full page"));
    assert.ok(html.includes("max-w-5xl"));
  });

  it("renders the Reviewer agent Autocomplete and custom focus area field in the Review tab", () => {
    const html = renderDrawer(
      { agent: "bugbounty-doer", runId: "run-42", source: "studio" },
      "review",
    );
    assert.ok(html.includes('data-slot="autocomplete"'));
    assert.ok(html.includes('id="conv-reviewer-input"'));
    assert.ok(html.includes('role="combobox"'));
    assert.ok(html.includes('placeholder="adi-agent (default)"'));
    assert.ok(html.includes("Review focus area (optional)"));
    assert.ok(html.includes('id="conv-review-focus"'));
  });

  it("builds sorted launchable reviewer agent options with adi-agent first", () => {
    const agents: Agent[] = [
      { name: "passive-bot", running: false, runnable: false },
      { name: "pty-only", running: false, caps: { answerable: false } },
      { name: "zeta-reviewer", displayName: "Zeta", project: "sec", running: false },
      { name: "alpha-star", starred: true, running: false },
      { name: "adi-agent", running: false },
    ];
    const options = reviewerAgentOptions(agents);
    assert.deepEqual(
      options.map((o) => o.value),
      ["adi-agent", "alpha-star", "zeta-reviewer"],
    );
    assert.equal(options[0].description, "default");
    assert.equal(options[2].label, "Zeta");
    assert.equal(options[2].description, "zeta-reviewer · sec");
  });
});
