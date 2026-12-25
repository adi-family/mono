import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MESSENGER_STICKERS,
  UNIQUE_EMOJI_CATALOG,
  filterEmojis,
  filterStickers,
  formatMessengerPreview,
  isEmojiOnlyMessage,
  loadRecentEmojis,
  loadRecentStickerIds,
  parseStickerMessage,
  recordRecentEmoji,
  recordRecentStickerId,
  stickerToken,
} from "./messenger-stickers";

function memoryStorage(): Storage {
  const backing = new Map<string, string>();
  return {
    get length() {
      return backing.size;
    },
    clear: () => backing.clear(),
    getItem: (k: string) => backing.get(k) ?? null,
    key: (i: number) => Array.from(backing.keys())[i] ?? null,
    removeItem: (k: string) => {
      backing.delete(k);
    },
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };
}

describe("messenger emoji and stickers", () => {
  it("encodes, parses, and previews standalone sticker messages", () => {
    assert.ok(MESSENGER_STICKERS.length >= 20);
    const token = stickerToken("vibe-ship-it");
    assert.equal(token, "[sticker:vibe-ship-it]");

    const parsed = parseStickerMessage(`  ${token}  `);
    assert.equal(parsed?.id, "vibe-ship-it");
    assert.equal(parsed?.emoji, "🚀");

    assert.equal(parseStickerMessage("[sticker:does-not-exist]"), null);
    assert.equal(parseStickerMessage(`hello ${token}`), null);

    assert.equal(formatMessengerPreview(token), "🚀 Ship it!");
    assert.equal(formatMessengerPreview("plain text"), "plain text");
  });

  it("detects 1 to 3 emoji-only messages for jumboji rendering", () => {
    assert.equal(isEmojiOnlyMessage("😂"), true);
    assert.equal(isEmojiOnlyMessage("🔥 🚀 🎉"), true);
    assert.equal(isEmojiOnlyMessage("❤️"), true);
    assert.equal(isEmojiOnlyMessage("👍🔥"), true);
    assert.equal(isEmojiOnlyMessage("😂🤣😊😍"), false);
    assert.equal(isEmojiOnlyMessage("hello 😂"), false);
    assert.equal(isEmojiOnlyMessage(""), false);
    assert.equal(isEmojiOnlyMessage("123"), false);
    assert.equal(isEmojiOnlyMessage("[sticker:vibe-lol]"), false);
  });

  it("filters emojis and stickers by category, pack, and keywords", () => {
    assert.ok(UNIQUE_EMOJI_CATALOG.length > 80);
    assert.ok(filterEmojis("rocket").some((e) => e.emoji === "🚀"));
    assert.ok(filterEmojis("", "smiles").every((e) => e.category === "smiles"));
    assert.ok(filterStickers("lgtm").some((s) => s.id === "mascot-dog-lgtm"));
    assert.ok(filterStickers("lgtm").some((s) => s.id === "vibe-lgtm"));
    assert.ok(filterStickers("", "mascots").every((s) => s.pack === "mascots"));
    assert.ok(filterStickers("", "vibes").every((s) => s.pack === "vibes"));
  });

  it("persists deduplicated recent emojis and stickers", () => {
    const storage = memoryStorage();
    assert.deepEqual(loadRecentEmojis(storage), []);
    recordRecentEmoji("🔥", storage);
    recordRecentEmoji("🚀", storage);
    recordRecentEmoji("🔥", storage);
    assert.deepEqual(loadRecentEmojis(storage), ["🔥", "🚀"]);

    assert.deepEqual(loadRecentStickerIds(storage), []);
    recordRecentStickerId("vibe-fire", storage);
    recordRecentStickerId("mascot-cat-gm", storage);
    recordRecentStickerId("vibe-fire", storage);
    recordRecentStickerId("unknown-sticker", storage);
    assert.deepEqual(loadRecentStickerIds(storage), ["vibe-fire", "mascot-cat-gm"]);
  });
});
