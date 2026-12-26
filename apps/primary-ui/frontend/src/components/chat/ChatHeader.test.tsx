import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";

import type { ConversationRef } from "../../lib/app-chat";
import { setExpertMode } from "../../lib/expert-mode";
import { ChatHeader, type ChatHeaderProps } from "./ChatHeader";

function withMockStorage(run: () => void) {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const map = new Map<string, string>();
  const storage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
  (globalThis as { window?: unknown }).window = {
    localStorage: storage,
    matchMedia: () => ({ matches: false }),
  };
  try {
    run();
  } finally {
    if (prevWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
}

function renderHeader(overrides: Partial<ChatHeaderProps> = {}) {
  const active: ConversationRef | null =
    "active" in overrides
      ? (overrides.active ?? null)
      : { agent: "adi-agent", runId: "run-42", source: "studio" };
  const props: ChatHeaderProps = {
    selectionKey: "test-selection",
    title: "Deploy check",
    active,
    selected: undefined,
    activeAgent: undefined,
    starred: false,
    running: false,
    isStopping: false,
    onRename: async () => {},
    onStar: async () => {},
    onStop: () => {},
    onOpenTools: () => {},
    ...overrides,
  };

  return renderToStaticMarkup(
    <MemoryRouter>
      <ChatHeader {...props} />
    </MemoryRouter>,
  );
}

describe("ChatHeader expert mode gating", () => {
  it("hides Conversation tools when expert mode is off", () => {
    withMockStorage(() => {
      const html = renderHeader();
      assert.ok(!html.includes('data-slot="chat-open-tools"'));
      assert.ok(!html.includes('data-slot="chat-open-trace"'));
    });
  });

  it("shows Conversation tools (and no standalone Execution Timeline button) when expert mode is enabled", () => {
    withMockStorage(() => {
      setExpertMode(true);
      const html = renderHeader();
      assert.ok(html.includes('data-slot="chat-open-tools"'));
      assert.ok(
        html.includes(
          'aria-label="Conversation tools (goals, review, tokens, prompt, timeline, terminal)"',
        ),
      );
      assert.ok(!html.includes('data-slot="chat-open-trace"'));
    });
  });

  it("keeps Conversation tools hidden without an active run or handler, even in expert mode", () => {
    withMockStorage(() => {
      setExpertMode(true);
      assert.ok(!renderHeader({ active: null }).includes('data-slot="chat-open-tools"'));
      assert.ok(!renderHeader({ onOpenTools: undefined }).includes('data-slot="chat-open-tools"'));
    });
  });

  it("renders Pin chat / Unpin chat controls instead of star controls", () => {
    withMockStorage(() => {
      const unpinned = renderHeader({ starred: false });
      assert.ok(unpinned.includes('aria-label="Pin chat"'));
      assert.ok(unpinned.includes('aria-pressed="false"'));
      assert.ok(!unpinned.includes('aria-label="Star chat"'));

      const pinned = renderHeader({ starred: true });
      assert.ok(pinned.includes('aria-label="Unpin chat"'));
      assert.ok(pinned.includes('aria-pressed="true"'));
      assert.ok(!pinned.includes('aria-label="Unstar chat"'));
    });
  });

  it("does not render call, refresh, or open-in-ADI controls in agent chats", () => {
    withMockStorage(() => {
      for (const enabled of [false, true]) {
        setExpertMode(enabled);
        const html = renderHeader();
        assert.ok(!html.includes('aria-label="Start call"'));
        assert.ok(!html.includes('aria-label="Refresh chat"'));
        assert.ok(!html.includes('aria-label="Open in ADI"'));
      }
    });
  });
});
