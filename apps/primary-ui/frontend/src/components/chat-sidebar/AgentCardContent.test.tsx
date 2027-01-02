import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { ConversationSection } from "../../lib/app-chat-sidebar";
import { AgentCardContent } from "./AgentCardContent";

type AgentSectionMeta = NonNullable<ConversationSection["agent"]>;

function makeAgent(overrides: Partial<AgentSectionMeta> = {}): AgentSectionMeta {
  return {
    name: "bugbounty",
    displayName: "bugbounty",
    starred: false,
    launchable: true,
    status: "running",
    statusLabel: "Running",
    attentionCount: 0,
    activeCount: 3,
    ...overrides,
  };
}

describe("AgentCardContent", () => {
  it("does not render an active chat count badge on running or awaiting agents", () => {
    const html = renderToStaticMarkup(<AgentCardContent agent={makeAgent({ activeCount: 3 })} />);
    assert.ok(!html.includes('data-slot="app-agent-active-badge"'));
    assert.ok(!html.includes("running or waiting"));
    assert.ok(html.includes('data-slot="app-agent-status"'));
    assert.ok(html.includes("Running"));
  });

  it("still renders unread and attention badges when present", () => {
    const html = renderToStaticMarkup(
      <AgentCardContent
        agent={makeAgent({
          status: "needs-answer",
          statusLabel: "Needs answer",
          attentionCount: 2,
          activeCount: 4,
          unreadCount: 5,
        })}
      />,
    );
    assert.ok(!html.includes('data-slot="app-agent-active-badge"'));
    assert.ok(html.includes('data-slot="app-agent-unread-badge"'));
    assert.ok(html.includes('data-slot="app-agent-attention-badge"'));
    assert.ok(html.includes("2 needing answer"));
  });
});
