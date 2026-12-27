import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BUILTIN_GIFS,
  filterLocalGifs,
  formatGifPreview,
  gifMarkdown,
  isGifMarkdownImage,
  isGifUrl,
  parseCustomApiResponse,
  parseGifAlt,
  parseGiphyResponse,
  parseKlipyResponse,
  parseStandaloneGifMessage,
  searchProviderGifs,
} from "./chat-gifs";
import { DEFAULT_GIF_PREFERENCES } from "./gif-preferences";
import { formatMessengerPreview } from "./messenger-stickers";
import { stripMarkdown } from "./strip-markdown";

describe("chat GIFs helpers and wire format", () => {
  it("encodes GIF markdown and parses standalone GIFs and previews", () => {
    assert.ok(BUILTIN_GIFS.length >= 12);
    const md = gifMarkdown({ title: "Ship [it]!", url: "/assets/gifs/ship-it.webp" });
    assert.equal(md, "![gif:Ship it!](/assets/gifs/ship-it.webp)");

    assert.deepEqual(parseGifAlt("gif:Ship it!"), { isExplicitGif: true, title: "Ship it!" });
    assert.deepEqual(parseGifAlt("gif"), { isExplicitGif: true, title: "" });
    assert.deepEqual(parseGifAlt("Regular photo"), {
      isExplicitGif: false,
      title: "Regular photo",
    });

    assert.equal(isGifUrl("/assets/gifs/ship-it.webp"), true);
    assert.equal(isGifUrl("https://example.com/dance.gif?w=300"), true);
    assert.equal(isGifUrl("https://media.giphy.com/media/123/giphy.webp"), true);
    assert.equal(isGifUrl("https://example.com/photo.png"), false);

    assert.equal(isGifMarkdownImage("https://example.com/photo.png", "gif:Surprise"), true);
    assert.equal(isGifMarkdownImage("https://example.com/photo.png", "Photo"), false);

    const parsed = parseStandaloneGifMessage(md);
    assert.deepEqual(parsed, {
      url: "/assets/gifs/ship-it.webp",
      title: "Ship it!",
      explicit: true,
    });

    const bare = parseStandaloneGifMessage("https://example.com/yay.gif");
    assert.deepEqual(bare, {
      url: "https://example.com/yay.gif",
      title: "",
      explicit: false,
    });
    assert.equal(
      parseStandaloneGifMessage("https://example.com/yay.gif", { autoEmbedUrls: false }),
      null,
    );
    assert.equal(
      parseStandaloneGifMessage("Look at ![gif:Ship it!](/assets/gifs/ship-it.webp)"),
      null,
    );

    assert.equal(formatGifPreview(md), "GIF · Ship it!");
    assert.equal(formatMessengerPreview(md), "GIF · Ship it!");
    assert.equal(stripMarkdown(md), "GIF · Ship it!");
    assert.equal(stripMarkdown("![gif](/assets/gifs/fire.webp)"), "GIF");
  });

  it("filters local GIFs by multi-word query and pack", () => {
    const rocket = filterLocalGifs(BUILTIN_GIFS, "rocket dragon");
    assert.equal(rocket.length, 1);
    assert.equal(rocket[0]?.id, "adi-ship-it");

    const devPack = filterLocalGifs(BUILTIN_GIFS, "", "dev");
    assert.ok(devPack.length >= 4);
    assert.ok(devPack.every((g) => g.pack === "dev"));
  });
});

describe("GIF provider parsers and search", () => {
  it("parses Klipy API responses", () => {
    const items = parseKlipyResponse({
      result: true,
      data: {
        data: [
          {
            id: 42,
            slug: "happy-cat",
            title: "Happy Cat",
            file: {
              md: { gif: { url: "https://static.klipy.com/cat-md.gif", width: 320, height: 240 } },
              sm: {
                webp: { url: "https://static.klipy.com/cat-sm.webp", width: 200, height: 150 },
                jpg: { url: "https://static.klipy.com/cat-sm.jpg" },
              },
            },
          },
        ],
      },
    });
    assert.equal(items.length, 1);
    assert.equal(items[0]?.id, "klipy:42");
    assert.equal(items[0]?.title, "Happy Cat");
    assert.equal(items[0]?.url, "https://static.klipy.com/cat-md.gif");
    assert.equal(items[0]?.previewUrl, "https://static.klipy.com/cat-sm.webp");
    assert.equal(items[0]?.stillUrl, "https://static.klipy.com/cat-sm.jpg");
  });

  it("parses GIPHY API responses", () => {
    const items = parseGiphyResponse({
      data: [
        {
          id: "abc",
          title: "Celebrate",
          images: {
            downsized_medium: { url: "https://media.giphy.com/media/abc/giphy.gif" },
            fixed_width: {
              url: "https://media.giphy.com/media/abc/200w.gif",
              width: "200",
              height: "150",
            },
            fixed_width_still: { url: "https://media.giphy.com/media/abc/200w_s.gif" },
          },
        },
      ],
    });
    assert.equal(items.length, 1);
    assert.equal(items[0]?.id, "giphy:abc");
    assert.equal(items[0]?.url, "https://media.giphy.com/media/abc/giphy.gif");
    assert.equal(items[0]?.previewUrl, "https://media.giphy.com/media/abc/200w.gif");
    assert.equal(items[0]?.stillUrl, "https://media.giphy.com/media/abc/200w_s.gif");
  });

  it("parses custom JSON API responses and rejects unsafe URLs", () => {
    const items = parseCustomApiResponse({
      results: [
        {
          id: "1",
          title: "Local Meme",
          url: "https://gifs.adi/meme.gif",
          poster: "https://gifs.adi/meme.jpg",
        },
        { id: "2", title: "Unsafe", url: "javascript:alert(1)" },
      ],
    });
    assert.equal(items.length, 1);
    assert.equal(items[0]?.title, "Local Meme");
    assert.equal(items[0]?.stillUrl, "https://gifs.adi/meme.jpg");
  });

  it("searches built-in GIFs locally and requires API keys for external providers", async () => {
    const local = await searchProviderGifs("lgtm", DEFAULT_GIF_PREFERENCES);
    assert.equal(local.items.length, 1);
    assert.equal(local.items[0]?.id, "adi-lgtm");

    const noKlipy = await searchProviderGifs("cat", {
      ...DEFAULT_GIF_PREFERENCES,
      provider: "klipy",
    });
    assert.equal(noKlipy.requiresConfiguration, true);
    assert.equal(noKlipy.items.length, 0);

    const noGiphy = await searchProviderGifs("cat", {
      ...DEFAULT_GIF_PREFERENCES,
      provider: "giphy",
    });
    assert.equal(noGiphy.requiresConfiguration, true);

    const originalFetch = globalThis.fetch;
    let seenUrl = "";
    let seenAuth = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      seenAuth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
      return new Response(
        JSON.stringify([{ id: "x", title: "Space Cat", url: "https://gifs.adi/space.gif" }]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      const custom = await searchProviderGifs("space cat", {
        ...DEFAULT_GIF_PREFERENCES,
        provider: "custom",
        customSearchUrl: "https://gifs.adi/search?q={query}&limit={limit}",
        customAuthHeader: "Bearer secret-token",
        resultLimit: 12,
      });
      assert.equal(seenUrl, "https://gifs.adi/search?q=space%20cat&limit=12");
      assert.equal(seenAuth, "Bearer secret-token");
      assert.equal(custom.items.length, 1);
      assert.equal(custom.items[0]?.title, "Space Cat");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
