import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EMOJI_CATALOG,
  MESSENGER_STICKERS,
  UNIQUE_EMOJI_CATALOG,
  detectCompletedEmojiShortcode,
  detectEmojiShortcodeTrigger,
  filterEmojis,
  filterStickers,
  formatMessengerPreview,
  isEmojiOnlyMessage,
  loadRecentEmojis,
  loadRecentStickerIds,
  parseStickerMessage,
  recordRecentEmoji,
  recordRecentStickerId,
  resolveExactEmojiShortcode,
  stickerToken,
  suggestEmojisForShortcode,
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

  it("keeps emoji catalog entries unique with valid shortcodes", () => {
    assert.equal(EMOJI_CATALOG.length, UNIQUE_EMOJI_CATALOG.length);
    const shortcodes = new Set<string>();
    for (const item of UNIQUE_EMOJI_CATALOG) {
      assert.ok(item.shortcode.length >= 1, `missing shortcode for ${item.emoji}`);
      assert.ok(!shortcodes.has(item.shortcode), `duplicate shortcode ${item.shortcode}`);
      shortcodes.add(item.shortcode);
    }
  });

  it("detects Telegram-style :shortcode triggers at valid boundaries", () => {
    assert.deepEqual(detectEmojiShortcodeTrigger("Ты меня игноришь :cry"), {
      start: 17,
      end: 21,
      query: "cry",
    });
    assert.deepEqual(detectEmojiShortcodeTrigger(":cry"), {
      start: 0,
      end: 4,
      query: "cry",
    });
    assert.deepEqual(detectEmojiShortcodeTrigger("(:+1"), {
      start: 1,
      end: 4,
      query: "+1",
    });
    assert.deepEqual(detectEmojiShortcodeTrigger("hello :cry, why?", 10), {
      start: 6,
      end: 10,
      query: "cry",
    });
    assert.deepEqual(detectEmojiShortcodeTrigger("line1\n:fire"), {
      start: 6,
      end: 11,
      query: "fire",
    });

    // Must NOT trigger on single-char emoticons, URLs, times, words, or inside [[... references.
    assert.equal(detectEmojiShortcodeTrigger("hello :D"), null);
    assert.equal(detectEmojiShortcodeTrigger("hello :P"), null);
    assert.equal(detectEmojiShortcodeTrigger("hello :c"), null);
    assert.equal(detectEmojiShortcodeTrigger("hello :)"), null);
    assert.equal(detectEmojiShortcodeTrigger("http://app.adi"), null);
    assert.equal(detectEmojiShortcodeTrigger("at 12:30"), null);
    assert.equal(detectEmojiShortcodeTrigger("foo:bar"), null);
    assert.equal(detectEmojiShortcodeTrigger("[[task:cry"), null);
  });

  it("ranks exact shortcodes first and boosts recently used emojis within a tier", () => {
    const cryMatches = suggestEmojisForShortcode("cry");
    assert.ok(cryMatches.length >= 2);
    assert.equal(cryMatches[0]?.emoji, "😢");
    assert.equal(cryMatches[0]?.shortcode, "cry");
    assert.ok(cryMatches.some((item) => item.emoji === "😭"));

    const plusOne = suggestEmojisForShortcode("+1");
    assert.equal(plusOne[0]?.emoji, "👍");

    const kebab = suggestEmojisForShortcode("heart-eyes");
    assert.equal(kebab[0]?.emoji, "😍");

    // Recent emoji wins ties within the same match tier (both match `heart` as keyword/substring).
    const blueHeartFirst = suggestEmojisForShortcode("blue_h", { recentEmojis: ["💙"] });
    assert.equal(blueHeartFirst[0]?.emoji, "💙");

    const recentSad = suggestEmojisForShortcode("sad", { recentEmojis: ["😭"] });
    assert.equal(recentSad[0]?.emoji, "😭");

    assert.deepEqual(suggestEmojisForShortcode("c"), []);
    assert.deepEqual(suggestEmojisForShortcode("zzzzzz"), []);
  });

  it("detects and resolves completed :shortcode: tokens", () => {
    assert.equal(resolveExactEmojiShortcode("cry")?.emoji, "😢");
    assert.equal(resolveExactEmojiShortcode("sob")?.emoji, "😭");
    assert.equal(resolveExactEmojiShortcode("+1")?.emoji, "👍");
    assert.equal(resolveExactEmojiShortcode("thumbsup")?.emoji, "👍");
    assert.equal(resolveExactEmojiShortcode("heart-eyes")?.emoji, "😍");

    const completed = detectCompletedEmojiShortcode("Ты меня игноришь :cry:");
    assert.equal(completed?.start, 17);
    assert.equal(completed?.end, 22);
    assert.equal(completed?.item.emoji, "😢");

    assert.equal(detectCompletedEmojiShortcode("12:30:00"), null);
    assert.equal(detectCompletedEmojiShortcode("foo:cry:"), null);
    assert.equal(detectCompletedEmojiShortcode("[[task:cry:"), null);
    assert.equal(detectCompletedEmojiShortcode(":not_a_real_emoji:"), null);
  });
});
