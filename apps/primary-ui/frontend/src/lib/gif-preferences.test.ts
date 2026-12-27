import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_GIF_PREFERENCES,
  GIF_PREFERENCES_STORAGE_KEY,
  addCustomGifToPrefs,
  areGifsEnabledFor,
  exportCustomGifsJson,
  gifMaxHeightPx,
  gifRadiusClass,
  isDefaultGifPreferences,
  isFavoriteGif,
  isSafeGifUrl,
  normalizeGifPreferences,
  parseCustomGifsImport,
  readGifPreferences,
  recordRecentGifInPrefs,
  removeCustomGifFromPrefs,
  resetGifPreferences,
  toggleFavoriteGifInPrefs,
  writeGifPreferences,
} from "./gif-preferences";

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

describe("gif preferences", () => {
  it("validates safe GIF URLs and rejects unsafe schemes", () => {
    assert.equal(isSafeGifUrl("https://example.com/party.gif"), true);
    assert.equal(isSafeGifUrl("http://gifs.adi/a.gif"), true);
    assert.equal(isSafeGifUrl("/assets/gifs/ship-it.webp"), true);
    assert.equal(isSafeGifUrl("/api/agents/attachment/abc123"), true);

    assert.equal(isSafeGifUrl("//evil.example/a.gif"), false);
    assert.equal(isSafeGifUrl("javascript:alert(1)"), false);
    assert.equal(isSafeGifUrl("data:text/html,<script>"), false);
    assert.equal(isSafeGifUrl("https://example.com/has space.gif"), false);
    assert.equal(isSafeGifUrl(""), false);
  });

  it("evaluates master disable and chat surface scopes accurately", () => {
    assert.equal(areGifsEnabledFor(DEFAULT_GIF_PREFERENCES, "messenger"), true);
    assert.equal(areGifsEnabledFor(DEFAULT_GIF_PREFERENCES, "agent"), true);

    const disabled = { ...DEFAULT_GIF_PREFERENCES, enabled: false };
    assert.equal(areGifsEnabledFor(disabled, "messenger"), false);
    assert.equal(areGifsEnabledFor(disabled, "agent"), false);

    const messengerOnly = { ...DEFAULT_GIF_PREFERENCES, scope: "messenger" as const };
    assert.equal(areGifsEnabledFor(messengerOnly, "messenger"), true);
    assert.equal(areGifsEnabledFor(messengerOnly, "agent"), false);

    const agentsOnly = { ...DEFAULT_GIF_PREFERENCES, scope: "agents" as const };
    assert.equal(areGifsEnabledFor(agentsOnly, "messenger"), false);
    assert.equal(areGifsEnabledFor(agentsOnly, "agent"), true);
  });

  it("normalizes, clamps, persists, and resets preferences", () => {
    withStorage((map) => {
      assert.deepEqual(readGifPreferences(), DEFAULT_GIF_PREFERENCES);
      assert.equal(isDefaultGifPreferences(readGifPreferences()), true);

      const normalized = normalizeGifPreferences({
        enabled: false,
        scope: "messenger",
        autoplay: "click",
        size: "custom",
        customMaxHeight: 9999,
        radius: "pill",
        showBadge: false,
        showCaption: "always",
        autoEmbedUrls: false,
        styleAttachments: false,
        sendBehavior: "insert",
        pickerColumns: 4,
        includeBuiltIn: false,
        provider: "klipy",
        klipyApiKey: "  demo-key  ",
        rating: "g",
        resultLimit: 2,
        customGifs: [
          { id: "ok", title: "Good", url: "https://example.com/ok.gif", tags: ["Fun", "fun"] },
          { id: "bad", title: "Bad", url: "javascript:alert(1)" },
        ],
      });

      assert.equal(normalized.enabled, false);
      assert.equal(normalized.customMaxHeight, 600);
      assert.equal(normalized.resultLimit, 8);
      assert.equal(normalized.klipyApiKey, "demo-key");
      assert.equal(normalized.customGifs.length, 1);
      assert.deepEqual(normalized.customGifs[0]?.tags, ["fun"]);
      assert.equal(gifMaxHeightPx(normalized), 600);
      assert.equal(gifRadiusClass(normalized.radius), "rounded-[20px]");

      writeGifPreferences(normalized);
      assert.ok(map.has(GIF_PREFERENCES_STORAGE_KEY));
      assert.equal(readGifPreferences().enabled, false);
      assert.equal(isDefaultGifPreferences(readGifPreferences()), false);

      resetGifPreferences();
      assert.equal(map.has(GIF_PREFERENCES_STORAGE_KEY), false);
      assert.equal(isDefaultGifPreferences(readGifPreferences()), true);
    });
  });

  it("manages favorites, recents, custom GIFs, and JSON export/import", () => {
    let prefs = DEFAULT_GIF_PREFERENCES;
    prefs = toggleFavoriteGifInPrefs(prefs, {
      id: "1",
      title: "Ship it!",
      url: "/assets/gifs/ship-it.webp",
    });
    assert.equal(isFavoriteGif(prefs, "/assets/gifs/ship-it.webp"), true);

    prefs = toggleFavoriteGifInPrefs(prefs, {
      id: "1",
      title: "Ship it!",
      url: "/assets/gifs/ship-it.webp",
    });
    assert.equal(isFavoriteGif(prefs, "/assets/gifs/ship-it.webp"), false);

    prefs = recordRecentGifInPrefs(prefs, {
      id: "a",
      title: "A",
      url: "https://example.com/a.gif",
    });
    prefs = recordRecentGifInPrefs(prefs, {
      id: "b",
      title: "B",
      url: "https://example.com/b.gif",
    });
    prefs = recordRecentGifInPrefs(prefs, {
      id: "a",
      title: "A",
      url: "https://example.com/a.gif",
    });
    assert.deepEqual(
      prefs.recentGifs.map((g) => g.url),
      ["https://example.com/a.gif", "https://example.com/b.gif"],
    );

    prefs = addCustomGifToPrefs(prefs, {
      id: "c1",
      title: "Cat",
      url: "https://example.com/cat.gif",
      tags: ["cat", "dance"],
    });
    assert.equal(prefs.customGifs.length, 1);

    const exported = exportCustomGifsJson(prefs);
    const imported = parseCustomGifsImport(exported);
    assert.equal(imported.error, undefined);
    assert.equal(imported.entries.length, 1);
    assert.equal(imported.entries[0]?.title, "Cat");
    assert.equal(imported.entries[0]?.url, "https://example.com/cat.gif");

    assert.ok(parseCustomGifsImport("not-json").error);
    assert.ok(parseCustomGifsImport('{"gifs": [{"url": "javascript:void(0)"}]}').error);

    prefs = removeCustomGifFromPrefs(prefs, "c1");
    assert.equal(prefs.customGifs.length, 0);
  });
});
