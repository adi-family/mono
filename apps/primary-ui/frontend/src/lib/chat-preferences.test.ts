import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  categoryDisplayMode,
  CHAT_PREFERENCES_STORAGE_KEY,
  DEFAULT_CHAT_PREFERENCES,
  defaultEventMode,
  eventDisplayMode,
  foldEventRulesForRequest,
  isDefaultChatPreferences,
  isDefaultEventModes,
  normalizeChatPreferences,
  readChatPreferences,
  resetChatPreferences,
  setCategoryMode,
  setEventMode,
  writeChatPreferences,
} from "./chat-preferences";

function withStorage(fn: (store: Map<string, string>) => void) {
  const map = new Map<string, string>();
  const storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = { localStorage: storage };
  try {
    fn(map);
  } finally {
    if (previous === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previous;
  }
}

describe("chat preferences", () => {
  it("sets visible, compacted, and hidden defaults including hidden agent.stopped/agent.updated and compacted tool calls", () => {
    assert.equal(defaultEventMode("turn.started"), "visible");
    assert.equal(defaultEventMode("agent.started"), "visible");
    assert.equal(defaultEventMode("agent.created"), "visible");
    assert.equal(defaultEventMode("agent.stopped"), "hidden");
    assert.equal(defaultEventMode("agent.updated"), "hidden");
    assert.equal(defaultEventMode("task.created"), "visible");
    assert.equal(defaultEventMode("knowledge.created"), "visible");
    assert.equal(defaultEventMode("tool.call"), "compacted");
    assert.equal(defaultEventMode("thinking"), "compacted");
    assert.equal(defaultEventMode("await.registered"), "compacted");
    assert.equal(defaultEventMode("workflow.started"), "compacted");
    assert.equal(DEFAULT_CHAT_PREFERENCES.compactPlatformNotes, true);
    assert.deepEqual(foldEventRulesForRequest(DEFAULT_CHAT_PREFERENCES), {});
  });

  it("supports visible, compacted, and hidden overrides per event and category, persists, and resets", () => {
    withStorage((map) => {
      assert.deepEqual(readChatPreferences(), DEFAULT_CHAT_PREFERENCES);
      assert.equal(categoryDisplayMode(readChatPreferences(), "agents"), "mixed");
      assert.equal(categoryDisplayMode(readChatPreferences(), "tasks"), "visible");
      assert.equal(categoryDisplayMode(readChatPreferences(), "other"), "compacted");

      // Hide tool calls completely and make await.registered visible.
      let prefs = setEventMode(readChatPreferences(), "tool.call", "hidden");
      prefs = setEventMode(prefs, "await.registered", "visible");
      writeChatPreferences(prefs);

      const loaded = readChatPreferences();
      assert.equal(isDefaultEventModes(loaded), false);
      assert.equal(eventDisplayMode(loaded, "tool.call"), "hidden");
      assert.equal(eventDisplayMode(loaded, "await.registered"), "visible");
      const rules = foldEventRulesForRequest(loaded);
      assert.ok(rules.visible_events?.includes("await.registered"));
      assert.ok(rules.hidden_events?.includes("tool.call"));
      assert.ok(rules.hidden_events?.includes("agent.stopped"));
      assert.ok(rules.hidden_events?.includes("agent.updated"));
      assert.ok(map.has(CHAT_PREFERENCES_STORAGE_KEY));

      // Hide the entire tasks category.
      writeChatPreferences(setCategoryMode(loaded, "tasks", "hidden"));
      assert.equal(categoryDisplayMode(readChatPreferences(), "tasks"), "hidden");
      assert.equal(eventDisplayMode(readChatPreferences(), "task.created"), "hidden");

      resetChatPreferences();
      assert.equal(isDefaultChatPreferences(readChatPreferences()), true);
      assert.deepEqual(foldEventRulesForRequest(readChatPreferences()), {});
      assert.equal(map.has(CHAT_PREFERENCES_STORAGE_KEY), false);
    });
  });

  it("migrates legacy visibleEvents storage and ignores invalid entries", () => {
    assert.deepEqual(normalizeChatPreferences(null), DEFAULT_CHAT_PREFERENCES);
    assert.deepEqual(normalizeChatPreferences("bad"), DEFAULT_CHAT_PREFERENCES);
    const parsed = normalizeChatPreferences({
      eventModes: {
        "tool.call": "hidden",
        "agent.started": "visible", // matches default -> pruned
        "bad.mode": "nope",
      },
      compactPlatformNotes: false,
    });
    assert.deepEqual(parsed, {
      eventModes: { "tool.call": "hidden" },
      compactPlatformNotes: false,
    });

    const migrated = normalizeChatPreferences({
      visibleEvents: ["agent.started", "await.registered"],
    });
    assert.equal(eventDisplayMode(migrated, "await.registered"), "visible");
    assert.equal(eventDisplayMode(migrated, "task.created"), "compacted");
  });
});
