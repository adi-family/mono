import {
  isSafeGifUrl,
  type GifContentRating,
  type GifPreferences,
  type SavedGifEntry,
} from "./gif-preferences";

export type GifSourceKind = "builtin" | "custom" | "klipy" | "giphy" | "custom-api";

export interface GifItem {
  id: string;
  title: string;
  url: string;
  previewUrl?: string;
  stillUrl?: string;
  width?: number;
  height?: number;
  pack?: string;
  tags?: readonly string[];
  source: GifSourceKind;
}

export interface GifSearchResult {
  items: GifItem[];
  error?: string;
  providerLabel: string;
  attribution?: string;
  requiresConfiguration?: boolean;
}

export const BUILTIN_GIF_PACKS = [
  { id: "dev", label: "Dev & Ship" },
  { id: "reactions", label: "Reactions" },
  { id: "vibes", label: "Vibes" },
] as const;

export const BUILTIN_GIFS: readonly GifItem[] = [
  {
    id: "adi-ship-it",
    title: "Ship it!",
    url: "/assets/gifs/ship-it.webp",
    width: 260,
    height: 196,
    pack: "dev",
    tags: ["ship", "deploy", "launch", "rocket", "dragon", "go", "release"],
    source: "builtin",
  },
  {
    id: "adi-lgtm",
    title: "LGTM!",
    url: "/assets/gifs/lgtm.webp",
    width: 260,
    height: 196,
    pack: "dev",
    tags: ["lgtm", "approve", "good", "dog", "yes", "ok", "check", "pr", "review"],
    source: "builtin",
  },
  {
    id: "adi-party",
    title: "Party time!",
    url: "/assets/gifs/party.webp",
    width: 260,
    height: 196,
    pack: "reactions",
    tags: ["party", "celebrate", "yay", "confetti", "rabbit", "congrats", "win"],
    source: "builtin",
  },
  {
    id: "adi-thinking",
    title: "Hmm…",
    url: "/assets/gifs/thinking.webp",
    width: 260,
    height: 196,
    pack: "reactions",
    tags: ["hmm", "thinking", "think", "owl", "wonder", "question", "review"],
    source: "builtin",
  },
  {
    id: "adi-gm-coffee",
    title: "GM coffee",
    url: "/assets/gifs/gm-coffee.webp",
    width: 260,
    height: 196,
    pack: "vibes",
    tags: ["gm", "morning", "coffee", "cat", "hello", "hi", "break"],
    source: "builtin",
  },
  {
    id: "adi-bug-squashed",
    title: "Bug fixed!",
    url: "/assets/gifs/bug-squashed.webp",
    width: 260,
    height: 196,
    pack: "dev",
    tags: ["bug", "fixed", "squashed", "croc", "crocodile", "debug", "done"],
    source: "builtin",
  },
  {
    id: "adi-loading",
    title: "Loading…",
    url: "/assets/gifs/loading.webp",
    width: 260,
    height: 196,
    pack: "dev",
    tags: ["loading", "wait", "slow", "turtle", "compiling", "building", "soon"],
    source: "builtin",
  },
  {
    id: "adi-on-it",
    title: "On it!",
    url: "/assets/gifs/on-it.webp",
    width: 260,
    height: 196,
    pack: "dev",
    tags: ["on it", "fast", "horse", "roger", "speed", "doing", "omw"],
    source: "builtin",
  },
  {
    id: "adi-vibing",
    title: "Vibing",
    url: "/assets/gifs/vibing.webp",
    width: 260,
    height: 196,
    pack: "vibes",
    tags: ["vibe", "vibing", "chill", "jellyfish", "sparkle", "music", "cool"],
    source: "builtin",
  },
  {
    id: "adi-fire",
    title: "Pure fire!",
    url: "/assets/gifs/fire.webp",
    width: 260,
    height: 196,
    pack: "reactions",
    tags: ["fire", "lit", "hot", "awesome", "flame", "burn", "amazing"],
    source: "builtin",
  },
  {
    id: "adi-sus",
    title: "Sus…",
    url: "/assets/gifs/sus.webp",
    width: 260,
    height: 196,
    pack: "reactions",
    tags: ["sus", "suspicious", "eyes", "snake", "doubt", "wait", "hmm"],
    source: "builtin",
  },
  {
    id: "adi-mind-blown",
    title: "Mind blown",
    url: "/assets/gifs/mind-blown.webp",
    width: 260,
    height: 196,
    pack: "reactions",
    tags: ["mind blown", "whoa", "wow", "boom", "shock", "rabbit", "epic"],
    source: "builtin",
  },
];

const BUILTIN_GIF_BY_URL = new Map(BUILTIN_GIFS.map((item) => [item.url, item]));

/** Encode a GIF into standard Markdown image syntax with an explicit `gif:` alt prefix. */
export function gifMarkdown(gif: { title?: string; url: string }): string {
  const url = gif.url.trim();
  const cleanTitle = (gif.title ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[\[\]]/g, "")
    .trim();
  const alt = cleanTitle ? `gif:${cleanTitle}` : "gif";
  const safeUrl = url.replace(/[()]/g, (ch) => encodeURIComponent(ch));
  return `![${alt}](${safeUrl})`;
}

const GIF_ALT_PREFIX_RE = /^gif(?::\s*(.*))?$/i;

/** Parse `gif:<title>` alt text into `{ isExplicitGif, title }`. */
export function parseGifAlt(alt?: string): { isExplicitGif: boolean; title: string } {
  const trimmed = (alt ?? "").trim();
  const match = trimmed.match(GIF_ALT_PREFIX_RE);
  if (!match) return { isExplicitGif: false, title: trimmed };
  return { isExplicitGif: true, title: (match[1] ?? "").trim() };
}

const GIF_PATH_EXT_RE = /\.gif(?:$|[?#])/i;
const BUILTIN_GIF_PATH_RE = /^\/assets\/gifs\/[a-z0-9_-]+\.(?:webp|gif)(?:$|[?#])/i;
const KNOWN_GIF_HOST_RE = /(?:^|\.)(?:giphy\.com|klipy\.com|tenor\.com|gfycat\.com|redd\.it)$/i;

/** Heuristic check for whether a URL points to an animated GIF or known GIF CDN asset. */
export function isGifUrl(raw?: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!isSafeGifUrl(trimmed)) return false;
  if (BUILTIN_GIF_PATH_RE.test(trimmed)) return true;
  if (GIF_PATH_EXT_RE.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed, "https://local.invalid");
    if (GIF_PATH_EXT_RE.test(parsed.pathname)) return true;
    if (
      KNOWN_GIF_HOST_RE.test(parsed.hostname) &&
      /\.(?:gif|webp)(?:$|[?#])/i.test(parsed.pathname)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function isGifMarkdownImage(src?: string, alt?: string): boolean {
  if (!src || !isSafeGifUrl(src)) return false;
  if (parseGifAlt(alt).isExplicitGif) return true;
  return isGifUrl(src);
}

const STANDALONE_MD_IMAGE_RE = /^!\[([^\]]*)\]\(([^)\s]+)\)$/;
const STANDALONE_URL_RE = /^https?:\/\/[^\s<>"]+$/i;

export interface ParsedStandaloneGif {
  url: string;
  title: string;
  explicit: boolean;
}

/**
 * Detect whether a chat message consists solely of a single GIF (either `![gif:Title](url)`,
 * `![Title](...gif)`, or a bare `.gif` URL when `autoEmbedUrls` is true).
 */
export function parseStandaloneGifMessage(
  text: string,
  options: { autoEmbedUrls?: boolean } = {},
): ParsedStandaloneGif | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes("\n")) return null;

  const mdMatch = trimmed.match(STANDALONE_MD_IMAGE_RE);
  if (mdMatch) {
    const alt = mdMatch[1] ?? "";
    const url = mdMatch[2] ?? "";
    if (!isSafeGifUrl(url)) return null;
    const parsedAlt = parseGifAlt(alt);
    if (parsedAlt.isExplicitGif || isGifUrl(url)) {
      const builtin = BUILTIN_GIF_BY_URL.get(url);
      return {
        url,
        title: parsedAlt.title || builtin?.title || "",
        explicit: parsedAlt.isExplicitGif,
      };
    }
    return null;
  }

  if (options.autoEmbedUrls !== false && STANDALONE_URL_RE.test(trimmed) && isGifUrl(trimmed)) {
    return { url: trimmed, title: "", explicit: false };
  }

  return null;
}

const INLINE_GIF_MD_RE = /!\[(gif(?::[^\]]*)?)\]\(([^)\s]+)\)/gi;

/** Replace GIF markdown tokens with clean human-readable labels for sidebar previews and quotes. */
export function formatGifPreview(text: string): string {
  const standalone = parseStandaloneGifMessage(text, { autoEmbedUrls: true });
  if (standalone) {
    return standalone.title ? `GIF · ${standalone.title}` : "GIF";
  }
  return text.replace(INLINE_GIF_MD_RE, (_full, alt: string) => {
    const { title } = parseGifAlt(alt);
    return title ? `[GIF: ${title}]` : "[GIF]";
  });
}

export function savedEntryToGifItem(
  entry: SavedGifEntry,
  source: GifSourceKind = "custom",
): GifItem {
  return {
    id: entry.id,
    title: entry.title,
    url: entry.url,
    previewUrl: entry.previewUrl,
    stillUrl: entry.stillUrl,
    width: entry.width,
    height: entry.height,
    pack: entry.pack,
    tags: entry.tags,
    source,
  };
}

export function filterLocalGifs(
  items: readonly GifItem[],
  query: string,
  pack?: string,
): GifItem[] {
  const q = query.trim().toLowerCase();
  const filteredByPack = pack ? items.filter((item) => item.pack === pack) : [...items];
  if (!q) return filteredByPack;
  const terms = q.split(/\s+/).filter(Boolean);
  return filteredByPack.filter((item) => {
    const haystack = [item.title, item.pack ?? "", ...(item.tags ?? [])].join(" ").toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function ratingToKlipyFilter(rating: GifContentRating): string {
  switch (rating) {
    case "g":
      return "high";
    case "pg":
      return "medium";
    case "pg-13":
      return "low";
    case "r":
      return "off";
  }
}

function readNestedUrl(
  obj: unknown,
  path: readonly string[],
): {
  url?: string;
  width?: number;
  height?: number;
} | null {
  let current: unknown = obj;
  for (const key of path) {
    if (!current || typeof current !== "object") return null;
    current = (current as Record<string, unknown>)[key];
  }
  if (typeof current === "string" && isSafeGifUrl(current)) {
    return { url: current };
  }
  if (current && typeof current === "object") {
    const rec = current as Record<string, unknown>;
    if (typeof rec.url === "string" && isSafeGifUrl(rec.url)) {
      return {
        url: rec.url,
        width: typeof rec.width === "number" ? rec.width : undefined,
        height: typeof rec.height === "number" ? rec.height : undefined,
      };
    }
  }
  return null;
}

/** Parse a Klipy API v1 trending/search JSON response into normalized `GifItem`s. */
export function parseKlipyResponse(payload: unknown): GifItem[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const dataObj =
    root.data && typeof root.data === "object" && !Array.isArray(root.data)
      ? (root.data as Record<string, unknown>)
      : root;
  const list = Array.isArray(dataObj.data)
    ? dataObj.data
    : Array.isArray(root.results)
      ? root.results
      : Array.isArray(root.data)
        ? root.data
        : [];
  const items: GifItem[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const main =
      readNestedUrl(rec, ["file", "md", "gif"]) ??
      readNestedUrl(rec, ["file", "hd", "gif"]) ??
      readNestedUrl(rec, ["file", "md", "webp"]) ??
      readNestedUrl(rec, ["file", "hd", "webp"]) ??
      readNestedUrl(rec, ["media_formats", "gif"]) ??
      readNestedUrl(rec, ["media_formats", "mediumgif"]) ??
      readNestedUrl(rec, ["file", "gif"]);
    if (!main?.url) continue;
    const preview =
      readNestedUrl(rec, ["file", "sm", "webp"]) ??
      readNestedUrl(rec, ["file", "sm", "gif"]) ??
      readNestedUrl(rec, ["file", "xs", "gif"]) ??
      readNestedUrl(rec, ["media_formats", "tinygif"]) ??
      main;
    const still =
      readNestedUrl(rec, ["file", "sm", "jpg"]) ??
      readNestedUrl(rec, ["file", "md", "jpg"]) ??
      readNestedUrl(rec, ["file", "hd", "jpg"]);
    const id = String(rec.id ?? rec.slug ?? `klipy-${i}`);
    const title =
      (typeof rec.title === "string" && rec.title.trim()) ||
      (typeof rec.content_description === "string" && rec.content_description.trim()) ||
      (typeof rec.slug === "string" ? rec.slug.replace(/-/g, " ") : "GIF");
    items.push({
      id: `klipy:${id}`,
      title,
      url: main.url,
      previewUrl: preview.url,
      stillUrl: still?.url,
      width: main.width ?? preview.width,
      height: main.height ?? preview.height,
      source: "klipy",
    });
  }
  return items;
}

/** Parse a GIPHY API v1 trending/search JSON response into normalized `GifItem`s. */
export function parseGiphyResponse(payload: unknown): GifItem[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const list = Array.isArray(root.data) ? root.data : [];
  const items: GifItem[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const images = rec.images && typeof rec.images === "object" ? rec.images : {};
    const main =
      readNestedUrl(images, ["downsized_medium"]) ??
      readNestedUrl(images, ["downsized"]) ??
      readNestedUrl(images, ["original"]) ??
      readNestedUrl(images, ["fixed_height"]);
    if (!main?.url) continue;
    const preview =
      readNestedUrl(images, ["fixed_width"]) ??
      readNestedUrl(images, ["fixed_width_small"]) ??
      main;
    const still =
      readNestedUrl(images, ["fixed_width_still"]) ??
      readNestedUrl(images, ["480w_still"]) ??
      readNestedUrl(images, ["original_still"]);
    const id = String(rec.id ?? `giphy-${i}`);
    const title = (typeof rec.title === "string" && rec.title.trim()) || "GIF";
    items.push({
      id: `giphy:${id}`,
      title,
      url: main.url,
      previewUrl: preview.url,
      stillUrl: still?.url,
      width: Number((images as Record<string, { width?: string }>).fixed_width?.width) || undefined,
      height:
        Number((images as Record<string, { height?: string }>).fixed_width?.height) || undefined,
      source: "giphy",
    });
  }
  return items;
}

/** Parse a custom JSON endpoint response supporting common list envelopes and field names. */
export function parseCustomApiResponse(payload: unknown): GifItem[] {
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object"
      ? Array.isArray((payload as { results?: unknown }).results)
        ? (payload as { results: unknown[] }).results
        : Array.isArray((payload as { items?: unknown }).items)
          ? (payload as { items: unknown[] }).items
          : Array.isArray((payload as { gifs?: unknown }).gifs)
            ? (payload as { gifs: unknown[] }).gifs
            : Array.isArray((payload as { data?: unknown }).data)
              ? (payload as { data: unknown[] }).data
              : []
      : [];
  const items: GifItem[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const url =
      (typeof rec.url === "string" && rec.url) ||
      (typeof rec.gifUrl === "string" && rec.gifUrl) ||
      (typeof rec.gif_url === "string" && rec.gif_url) ||
      (typeof rec.src === "string" && rec.src) ||
      "";
    if (!isSafeGifUrl(url)) continue;
    const previewUrl =
      (typeof rec.previewUrl === "string" && rec.previewUrl) ||
      (typeof rec.preview_url === "string" && rec.preview_url) ||
      undefined;
    const stillUrl =
      (typeof rec.stillUrl === "string" && rec.stillUrl) ||
      (typeof rec.still_url === "string" && rec.still_url) ||
      (typeof rec.poster === "string" && rec.poster) ||
      undefined;
    const title =
      (typeof rec.title === "string" && rec.title.trim()) ||
      (typeof rec.name === "string" && rec.name.trim()) ||
      (typeof rec.alt === "string" && rec.alt.trim()) ||
      "GIF";
    items.push({
      id: `custom-api:${String(rec.id ?? i)}`,
      title,
      url,
      ...(previewUrl && isSafeGifUrl(previewUrl) ? { previewUrl } : {}),
      ...(stillUrl && isSafeGifUrl(stillUrl) ? { stillUrl } : {}),
      ...(typeof rec.width === "number" && rec.width > 0 ? { width: rec.width } : {}),
      ...(typeof rec.height === "number" && rec.height > 0 ? { height: rec.height } : {}),
      source: "custom-api",
    });
  }
  return items;
}

export async function searchProviderGifs(
  query: string,
  prefs: GifPreferences,
  signal?: AbortSignal,
): Promise<GifSearchResult> {
  const q = query.trim();
  const limit = prefs.resultLimit;

  if (prefs.provider === "builtin") {
    const localPool: GifItem[] = [
      ...prefs.customGifs.map((g) => savedEntryToGifItem(g, "custom")),
      ...(prefs.includeBuiltIn ? BUILTIN_GIFS : []),
    ];
    return {
      items: filterLocalGifs(localPool, q),
      providerLabel: "Local & ADI pack",
    };
  }

  if (prefs.provider === "klipy") {
    const key = prefs.klipyApiKey.trim();
    if (!key) {
      return {
        items: [],
        providerLabel: "Klipy",
        requiresConfiguration: true,
        error: "Add a free Klipy API key in Settings → Preferences to search Klipy GIFs.",
      };
    }
    const endpoint = q ? "search" : "trending";
    const params = new URLSearchParams({
      page: "1",
      per_page: String(limit),
      content_filter: ratingToKlipyFilter(prefs.rating),
    });
    if (q) params.set("q", q);
    const url = `https://api.klipy.com/api/v1/${encodeURIComponent(key)}/gifs/${endpoint}?${params.toString()}`;
    try {
      const response = await fetch(url, { signal });
      if (!response.ok) {
        return {
          items: [],
          providerLabel: "Klipy",
          error: `Klipy returned HTTP ${response.status}. Check your API key in Preferences.`,
        };
      }
      const data = await response.json();
      return {
        items: parseKlipyResponse(data),
        providerLabel: "Klipy",
        attribution: "Powered by KLIPY",
      };
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") {
        return { items: [], providerLabel: "Klipy" };
      }
      return {
        items: [],
        providerLabel: "Klipy",
        error: "Could not reach Klipy right now.",
      };
    }
  }

  if (prefs.provider === "giphy") {
    const key = prefs.giphyApiKey.trim();
    if (!key) {
      return {
        items: [],
        providerLabel: "GIPHY",
        requiresConfiguration: true,
        error: "Add a GIPHY API key in Settings → Preferences to search GIPHY GIFs.",
      };
    }
    const endpoint = q ? "search" : "trending";
    const params = new URLSearchParams({
      api_key: key,
      limit: String(limit),
      rating: prefs.rating,
    });
    if (q) params.set("q", q);
    const url = `https://api.giphy.com/v1/gifs/${endpoint}?${params.toString()}`;
    try {
      const response = await fetch(url, { signal });
      if (!response.ok) {
        return {
          items: [],
          providerLabel: "GIPHY",
          error: `GIPHY returned HTTP ${response.status}. Check your API key in Preferences.`,
        };
      }
      const data = await response.json();
      return {
        items: parseGiphyResponse(data),
        providerLabel: "GIPHY",
        attribution: "Powered by GIPHY",
      };
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") {
        return { items: [], providerLabel: "GIPHY" };
      }
      return {
        items: [],
        providerLabel: "GIPHY",
        error: "Could not reach GIPHY right now.",
      };
    }
  }

  // Custom JSON endpoint
  const template = q
    ? prefs.customSearchUrl.trim()
    : prefs.customTrendingUrl.trim() || prefs.customSearchUrl.trim();
  if (!template) {
    return {
      items: [],
      providerLabel: "Custom API",
      requiresConfiguration: true,
      error: "Configure a custom GIF JSON search URL in Settings → Preferences.",
    };
  }
  const builtUrl = template
    .replace(/\{query\}/gi, encodeURIComponent(q))
    .replace(/\{limit\}/gi, String(limit));
  if (!isSafeGifUrl(builtUrl)) {
    return {
      items: [],
      providerLabel: "Custom API",
      error: "Custom GIF endpoint must be an http(s) or relative path URL.",
    };
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (prefs.customAuthHeader.trim()) {
    headers.Authorization = prefs.customAuthHeader.trim();
  }
  try {
    const response = await fetch(builtUrl, { headers, signal });
    if (!response.ok) {
      return {
        items: [],
        providerLabel: "Custom API",
        error: `Custom GIF API returned HTTP ${response.status}.`,
      };
    }
    const data = await response.json();
    return {
      items: parseCustomApiResponse(data),
      providerLabel: "Custom API",
    };
  } catch (err) {
    if ((err as { name?: string })?.name === "AbortError") {
      return { items: [], providerLabel: "Custom API" };
    }
    return {
      items: [],
      providerLabel: "Custom API",
      error: "Could not reach your custom GIF endpoint.",
    };
  }
}
