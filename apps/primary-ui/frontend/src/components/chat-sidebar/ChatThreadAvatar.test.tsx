import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ChatThreadAvatar } from "./ChatThreadAvatar";

describe("ChatThreadAvatar", () => {
  it("renders a circular chat icon container with a centered icon and mini agent badge", () => {
    const html = renderToStaticMarkup(<ChatThreadAvatar agentAvatar="preset:cat_v1" />);
    assert.ok(html.includes('data-slot="app-chat-thread-avatar"'));
    assert.ok(html.includes('data-slot="app-chat-thread-agent-badge"'));
    assert.ok(html.includes("rounded-full"));
    assert.ok(!html.includes("-translate-x-"));
    assert.ok(html.includes("-translate-y-0.5"));
    assert.ok(html.includes("<svg"));
    assert.ok(html.includes("<img"));
    assert.ok(html.includes("size-4"));
  });

  it("falls back to the mini bot icon when the agent has no custom avatar", () => {
    const html = renderToStaticMarkup(<ChatThreadAvatar agentAvatar={null} active />);
    assert.ok(html.includes('data-slot="app-chat-thread-avatar"'));
    assert.ok(html.includes('data-slot="app-chat-thread-agent-badge"'));
    assert.ok(!html.includes("<img"));
    assert.ok(html.includes("bg-foreground/10"));
  });
});
