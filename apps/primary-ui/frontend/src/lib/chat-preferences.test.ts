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
  LEGACY_CHAT_PREFERENCES_STORAGE_KEY,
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
  it("compacts all non-hidden timeline events by default while keeping stopped/updated/reaction hidden", () => {
    assert.equal(defaultEventMode("turn.started"), "compacted");
    assert.equal(defaultEventMode("agent.started"), "compacted");
    assert.equal(defaultEventMode("agent.created"), "compacted");
    assert.equal(defaultEventMode("agent.stopped"), "hidden");
    assert.equal(defaultEventMode("agent.updated"), "hidden");
    assert.equal(defaultEventMode("message.reaction"), "hidden");
    assert.equal(defaultEventMode("session.status"), "hidden");
    assert.equal(defaultEventMode("task.created"), "compacted");
    assert.equal(defaultEventMode("knowledge.created"), "compacted");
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
      assert.equal(categoryDisplayMode(readChatPreferences(), "turns"), "compacted");
      assert.equal(categoryDisplayMode(readChatPreferences(), "agents"), "mixed");
      assert.equal(categoryDisplayMode(readChatPreferences(), "tasks"), "compacted");
      assert.equal(categoryDisplayMode(readChatPreferences(), "knowledge"), "compacted");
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
      assert.deepEqual(rules.visible_events, ["await.registered"]);
      assert.ok(rules.hidden_events?.includes("tool.call"));
      assert.ok(rules.hidden_events?.includes("agent.stopped"));
      assert.ok(rules.hidden_events?.includes("agent.updated"));
      assert.ok(rules.hidden_events?.includes("message.reaction"));
      assert.ok(rules.hidden_events?.includes("session.status"));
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

  it("resets v1 event modes to all-compacted defaults on upgrade while preserving compactPlatformNotes", () => {
    withStorage((map) => {
      map.set(
        LEGACY_CHAT_PREFERENCES_STORAGE_KEY,
        JSON.stringify({
          eventModes: { "agent.started": "visible", "task.created": "visible" },
          compactPlatformNotes: false,
        }),
      );
      const migrated = readChatPreferences();
      assert.deepEqual(migrated, { eventModes: {}, compactPlatformNotes: false });
      assert.equal(eventDisplayMode(migrated, "agent.started"), "compacted");
      assert.equal(eventDisplayMode(migrated, "task.created"), "compacted");
      assert.equal(map.has(LEGACY_CHAT_PREFERENCES_STORAGE_KEY), false);
      assert.equal(
        map.get(CHAT_PREFERENCES_STORAGE_KEY),
        JSON.stringify({ eventModes: {}, compactPlatformNotes: false }),
      );
      resetChatPreferences();
    });

    withStorage((map) => {
      map.set(
        LEGACY_CHAT_PREFERENCES_STORAGE_KEY,
        JSON.stringify({
          eventModes: { "turn.started": "visible" },
          compactPlatformNotes: true,
        }),
      );
      const migrated = readChatPreferences();
      assert.deepEqual(migrated, DEFAULT_CHAT_PREFERENCES);
      assert.equal(map.has(LEGACY_CHAT_PREFERENCES_STORAGE_KEY), false);
      assert.equal(map.has(CHAT_PREFERENCES_STORAGE_KEY), false);
    });
  });

  it("migrates legacy visibleEvents storage and ignores invalid entries", () => {
    assert.deepEqual(normalizeChatPreferences(null), DEFAULT_CHAT_PREFERENCES);
    assert.deepEqual(normalizeChatPreferences("bad"), DEFAULT_CHAT_PREFERENCES);
    const parsed = normalizeChatPreferences({
      eventModes: {
        "tool.call": "hidden",
        "agent.started": "compacted", // matches default -> pruned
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
    assert.equal(eventDisplayMode(migrated, "agent.started"), "visible");
    assert.equal(eventDisplayMode(migrated, "await.registered"), "visible");
    assert.equal(eventDisplayMode(migrated, "task.created"), "compacted");
  });
});
