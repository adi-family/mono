import { useSyncExternalStore } from "react";

export type GifChatScope = "all" | "messenger" | "agents";
export type GifAutoplayMode = "always" | "system" | "hover" | "click";
export type GifSizePreset = "compact" | "medium" | "large" | "xl" | "custom";
export type GifCornerRadius = "none" | "subtle" | "rounded" | "pill";
export type GifCaptionMode = "hover" | "always" | "never";
export type GifSendBehavior = "send" | "insert";
export type GifPickerColumns = 2 | 3 | 4;
export type GifProviderKind = "builtin" | "klipy" | "giphy" | "custom";
export type GifContentRating = "g" | "pg" | "pg-13" | "r";

export interface SavedGifEntry {
  id: string;
  title: string;
  url: string;
  previewUrl?: string;
  stillUrl?: string;
  width?: number;
  height?: number;
  pack?: string;
  tags?: string[];
  addedAt: number;
}

export interface GifPreferences {
  /** Master switch: when false, hides all GIF pickers/tabs and suppresses GIF image loading/playback everywhere. */
  enabled: boolean;
  /** Which chat surfaces enable GIFs. */
  scope: GifChatScope;
  /** Motion / playback behavior for GIFs in chat messages. */
  autoplay: GifAutoplayMode;
  /** Max height preset for rendered GIFs in chat. */
  size: GifSizePreset;
  /** Pixel max-height when `size === "custom"` (100–600). */
  customMaxHeight: number;
  /** Corner radius style for GIF cards. */
  radius: GifCornerRadius;
  /** Show a subtle `GIF` badge on GIFs in chat. */
  showBadge: boolean;
  /** When to display a GIF's caption/title. */
  showCaption: GifCaptionMode;
  /** Automatically render bare `.gif` URLs posted in chat as inline GIF players. */
  autoEmbedUrls: boolean;
  /** Apply GIF display and playback settings to uploaded `image/gif` attachments. */
  styleAttachments: boolean;
  /** Clicking a GIF in the picker either sends immediately or inserts markdown into the draft. */
  sendBehavior: GifSendBehavior;
  /** Grid columns inside the GIF picker. */
  pickerColumns: GifPickerColumns;
  /** Include the bundled offline ADI animated reaction GIFs in the picker. */
  includeBuiltIn: boolean;
  /** Search provider for live GIF search in the picker. */
  provider: GifProviderKind;
  /** Klipy API key (free lifetime developer key at partner.klipy.com). */
  klipyApiKey: string;
  /** GIPHY API key (developers.giphy.com). */
  giphyApiKey: string;
  /** Custom JSON search endpoint template supporting `{query}` and `{limit}`. */
  customSearchUrl: string;
  /** Optional custom JSON trending endpoint supporting `{limit}`. */
  customTrendingUrl: string;
  /** Optional Authorization header value for custom JSON provider requests. */
  customAuthHeader: string;
  /** Content safety rating for external providers (Klipy / GIPHY). */
  rating: GifContentRating;
  /** Max results fetched per external search/trending request (8–50). */
  resultLimit: number;
  /** User-added custom GIFs (by URL or uploaded attachment). */
  customGifs: SavedGifEntry[];
  /** Starred GIFs from any source. */
  favorites: SavedGifEntry[];
  /** Recently picked GIFs. */
  recentGifs: SavedGifEntry[];
}

export const GIF_SIZE_HEIGHT_PX: Record<Exclude<GifSizePreset, "custom">, number> = {
  compact: 160,
  medium: 260,
  large: 360,
  xl: 460,
};

export const GIF_MIN_CUSTOM_HEIGHT = 100;
export const GIF_MAX_CUSTOM_HEIGHT = 600;
export const GIF_MIN_RESULT_LIMIT = 8;
export const GIF_MAX_RESULT_LIMIT = 50;
export const MAX_CUSTOM_GIFS = 200;
export const MAX_FAVORITE_GIFS = 120;
export const MAX_RECENT_GIFS = 24;

export const DEFAULT_GIF_PREFERENCES: GifPreferences = {
  enabled: true,
  scope: "all",
  autoplay: "always",
  size: "medium",
  customMaxHeight: 260,
  radius: "rounded",
  showBadge: true,
  showCaption: "hover",
  autoEmbedUrls: true,
  styleAttachments: true,
  sendBehavior: "send",
  pickerColumns: 2,
  includeBuiltIn: true,
  provider: "builtin",
  klipyApiKey: "",
  giphyApiKey: "",
  customSearchUrl: "",
  customTrendingUrl: "",
  customAuthHeader: "",
  rating: "pg",
  resultLimit: 24,
  customGifs: [],
  favorites: [],
  recentGifs: [],
};

export const GIF_PREFERENCES_STORAGE_KEY = "adi.chat.gifs.v1";

/** Allow only http(s) URLs or root-relative local asset/attachment paths (rejecting `//` and unsafe schemes). */
export function isSafeGifUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s<>"]/u.test(trimmed)) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function asString(value: unknown, maxLen = 512): string {
  return typeof value === "string" ? value.trim().slice(0, maxLen) : "";
}

function normalizeSavedGifEntry(raw: unknown): SavedGifEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const url = asString(r.url, 2048);
  if (!isSafeGifUrl(url)) return null;
  const id = asString(r.id, 128) || url;
  const title = asString(r.title, 120) || "GIF";
  const previewUrl = asString(r.previewUrl, 2048);
  const stillUrl = asString(r.stillUrl, 2048);
  const pack = asString(r.pack, 48);
  const tags = Array.isArray(r.tags)
    ? Array.from(
        new Set(
          r.tags
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.trim().toLowerCase().slice(0, 32))
            .filter(Boolean),
        ),
      ).slice(0, 12)
    : undefined;
  const width =
    typeof r.width === "number" && Number.isFinite(r.width) && r.width > 0
      ? Math.round(r.width)
      : undefined;
  const height =
    typeof r.height === "number" && Number.isFinite(r.height) && r.height > 0
      ? Math.round(r.height)
      : undefined;
  const addedAt =
    typeof r.addedAt === "number" && Number.isFinite(r.addedAt) && r.addedAt > 0
      ? Math.round(r.addedAt)
      : 0;
  return {
    id,
    title,
    url,
    ...(previewUrl && isSafeGifUrl(previewUrl) ? { previewUrl } : {}),
    ...(stillUrl && isSafeGifUrl(stillUrl) ? { stillUrl } : {}),
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(pack ? { pack } : {}),
    ...(tags?.length ? { tags } : {}),
    addedAt,
  };
}

function normalizeSavedGifList(raw: unknown, max: number): SavedGifEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SavedGifEntry[] = [];
  for (const item of raw) {
    const normalized = normalizeSavedGifEntry(item);
    if (!normalized) continue;
    if (seen.has(normalized.url)) continue;
    seen.add(normalized.url);
    out.push(normalized);
    if (out.length >= max) break;
  }
  return out;
}

export function normalizeGifPreferences(raw: unknown): GifPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ...DEFAULT_GIF_PREFERENCES,
      customGifs: [],
      favorites: [],
      recentGifs: [],
    };
  }
  const r = raw as Record<string, unknown>;
  const scope: GifChatScope =
    r.scope === "all" || r.scope === "messenger" || r.scope === "agents"
      ? r.scope
      : DEFAULT_GIF_PREFERENCES.scope;
  const autoplay: GifAutoplayMode =
    r.autoplay === "always" ||
    r.autoplay === "system" ||
    r.autoplay === "hover" ||
    r.autoplay === "click"
      ? r.autoplay
      : DEFAULT_GIF_PREFERENCES.autoplay;
  const size: GifSizePreset =
    r.size === "compact" ||
    r.size === "medium" ||
    r.size === "large" ||
    r.size === "xl" ||
    r.size === "custom"
      ? r.size
      : DEFAULT_GIF_PREFERENCES.size;
  const radius: GifCornerRadius =
    r.radius === "none" || r.radius === "subtle" || r.radius === "rounded" || r.radius === "pill"
      ? r.radius
      : DEFAULT_GIF_PREFERENCES.radius;
  const showCaption: GifCaptionMode =
    r.showCaption === "hover" || r.showCaption === "always" || r.showCaption === "never"
      ? r.showCaption
      : DEFAULT_GIF_PREFERENCES.showCaption;
  const sendBehavior: GifSendBehavior =
    r.sendBehavior === "send" || r.sendBehavior === "insert"
      ? r.sendBehavior
      : DEFAULT_GIF_PREFERENCES.sendBehavior;
  const pickerColumns: GifPickerColumns =
    r.pickerColumns === 2 || r.pickerColumns === 3 || r.pickerColumns === 4
      ? r.pickerColumns
      : DEFAULT_GIF_PREFERENCES.pickerColumns;
  const provider: GifProviderKind =
    r.provider === "builtin" ||
    r.provider === "klipy" ||
    r.provider === "giphy" ||
    r.provider === "custom"
      ? r.provider
      : DEFAULT_GIF_PREFERENCES.provider;
  const rating: GifContentRating =
    r.rating === "g" || r.rating === "pg" || r.rating === "pg-13" || r.rating === "r"
      ? r.rating
      : DEFAULT_GIF_PREFERENCES.rating;

  return {
    enabled: typeof r.enabled === "boolean" ? r.enabled : DEFAULT_GIF_PREFERENCES.enabled,
    scope,
    autoplay,
    size,
    customMaxHeight: clampInt(
      r.customMaxHeight,
      DEFAULT_GIF_PREFERENCES.customMaxHeight,
      GIF_MIN_CUSTOM_HEIGHT,
      GIF_MAX_CUSTOM_HEIGHT,
    ),
    radius,
    showBadge: typeof r.showBadge === "boolean" ? r.showBadge : DEFAULT_GIF_PREFERENCES.showBadge,
    showCaption,
    autoEmbedUrls:
      typeof r.autoEmbedUrls === "boolean"
        ? r.autoEmbedUrls
        : DEFAULT_GIF_PREFERENCES.autoEmbedUrls,
    styleAttachments:
      typeof r.styleAttachments === "boolean"
        ? r.styleAttachments
        : DEFAULT_GIF_PREFERENCES.styleAttachments,
    sendBehavior,
    pickerColumns,
    includeBuiltIn:
      typeof r.includeBuiltIn === "boolean"
        ? r.includeBuiltIn
        : DEFAULT_GIF_PREFERENCES.includeBuiltIn,
    provider,
    klipyApiKey: asString(r.klipyApiKey, 256),
    giphyApiKey: asString(r.giphyApiKey, 256),
    customSearchUrl: asString(r.customSearchUrl, 1024),
    customTrendingUrl: asString(r.customTrendingUrl, 1024),
    customAuthHeader: asString(r.customAuthHeader, 512),
    rating,
    resultLimit: clampInt(
      r.resultLimit,
      DEFAULT_GIF_PREFERENCES.resultLimit,
      GIF_MIN_RESULT_LIMIT,
      GIF_MAX_RESULT_LIMIT,
    ),
    customGifs: normalizeSavedGifList(r.customGifs, MAX_CUSTOM_GIFS),
    favorites: normalizeSavedGifList(r.favorites, MAX_FAVORITE_GIFS),
    recentGifs: normalizeSavedGifList(r.recentGifs, MAX_RECENT_GIFS),
  };
}

export function isDefaultGifPreferences(prefs: GifPreferences): boolean {
  return (
    prefs.enabled === DEFAULT_GIF_PREFERENCES.enabled &&
    prefs.scope === DEFAULT_GIF_PREFERENCES.scope &&
    prefs.autoplay === DEFAULT_GIF_PREFERENCES.autoplay &&
    prefs.size === DEFAULT_GIF_PREFERENCES.size &&
    prefs.customMaxHeight === DEFAULT_GIF_PREFERENCES.customMaxHeight &&
    prefs.radius === DEFAULT_GIF_PREFERENCES.radius &&
    prefs.showBadge === DEFAULT_GIF_PREFERENCES.showBadge &&
    prefs.showCaption === DEFAULT_GIF_PREFERENCES.showCaption &&
    prefs.autoEmbedUrls === DEFAULT_GIF_PREFERENCES.autoEmbedUrls &&
    prefs.styleAttachments === DEFAULT_GIF_PREFERENCES.styleAttachments &&
    prefs.sendBehavior === DEFAULT_GIF_PREFERENCES.sendBehavior &&
    prefs.pickerColumns === DEFAULT_GIF_PREFERENCES.pickerColumns &&
    prefs.includeBuiltIn === DEFAULT_GIF_PREFERENCES.includeBuiltIn &&
    prefs.provider === DEFAULT_GIF_PREFERENCES.provider &&
    prefs.klipyApiKey === "" &&
    prefs.giphyApiKey === "" &&
    prefs.customSearchUrl === "" &&
    prefs.customTrendingUrl === "" &&
    prefs.customAuthHeader === "" &&
    prefs.rating === DEFAULT_GIF_PREFERENCES.rating &&
    prefs.resultLimit === DEFAULT_GIF_PREFERENCES.resultLimit &&
    prefs.customGifs.length === 0 &&
    prefs.favorites.length === 0 &&
    prefs.recentGifs.length === 0
  );
}

/** Whether GIFs are enabled for a given chat surface (`messenger` rooms or `agent` threads). */
export function areGifsEnabledFor(prefs: GifPreferences, surface: "messenger" | "agent"): boolean {
  if (!prefs.enabled) return false;
  if (prefs.scope === "all") return true;
  if (prefs.scope === "messenger") return surface === "messenger";
  return surface === "agent";
}

export function gifMaxHeightPx(prefs: GifPreferences): number {
  if (prefs.size === "custom") {
    return clampInt(
      prefs.customMaxHeight,
      DEFAULT_GIF_PREFERENCES.customMaxHeight,
      GIF_MIN_CUSTOM_HEIGHT,
      GIF_MAX_CUSTOM_HEIGHT,
    );
  }
  return GIF_SIZE_HEIGHT_PX[prefs.size];
}

export function gifRadiusClass(radius: GifCornerRadius): string {
  switch (radius) {
    case "none":
      return "rounded-none";
    case "subtle":
      return "rounded-md";
    case "rounded":
      return "rounded-xl";
    case "pill":
      return "rounded-[20px]";
  }
}

export function isFavoriteGif(prefs: GifPreferences, url: string): boolean {
  const target = url.trim();
  return prefs.favorites.some((item) => item.url === target);
}

export function toggleFavoriteGifInPrefs(
  prefs: GifPreferences,
  entry: Omit<SavedGifEntry, "addedAt"> & { addedAt?: number },
): GifPreferences {
  const url = entry.url.trim();
  if (!isSafeGifUrl(url)) return prefs;
  const exists = prefs.favorites.some((item) => item.url === url);
  const favorites = exists
    ? prefs.favorites.filter((item) => item.url !== url)
    : [
        {
          ...entry,
          url,
          addedAt: entry.addedAt ?? Date.now(),
        },
        ...prefs.favorites,
      ].slice(0, MAX_FAVORITE_GIFS);
  return { ...prefs, favorites };
}

export function recordRecentGifInPrefs(
  prefs: GifPreferences,
  entry: Omit<SavedGifEntry, "addedAt"> & { addedAt?: number },
): GifPreferences {
  const url = entry.url.trim();
  if (!isSafeGifUrl(url)) return prefs;
  const recentGifs = [
    {
      ...entry,
      url,
      addedAt: entry.addedAt ?? Date.now(),
    },
    ...prefs.recentGifs.filter((item) => item.url !== url),
  ].slice(0, MAX_RECENT_GIFS);
  return { ...prefs, recentGifs };
}

export function addCustomGifToPrefs(
  prefs: GifPreferences,
  entry: Omit<SavedGifEntry, "id" | "addedAt"> & { id?: string; addedAt?: number },
): GifPreferences {
  const url = entry.url.trim();
  if (!isSafeGifUrl(url)) return prefs;
  const id = entry.id?.trim() || `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const nextEntry: SavedGifEntry = {
    id,
    title: entry.title.trim() || "Custom GIF",
    url,
    ...(entry.previewUrl && isSafeGifUrl(entry.previewUrl) ? { previewUrl: entry.previewUrl } : {}),
    ...(entry.stillUrl && isSafeGifUrl(entry.stillUrl) ? { stillUrl: entry.stillUrl } : {}),
    ...(entry.width ? { width: entry.width } : {}),
    ...(entry.height ? { height: entry.height } : {}),
    ...(entry.pack?.trim() ? { pack: entry.pack.trim().slice(0, 48) } : {}),
    ...(entry.tags?.length
      ? {
          tags: Array.from(
            new Set(entry.tags.map((t) => t.trim().toLowerCase()).filter(Boolean)),
          ).slice(0, 12),
        }
      : {}),
    addedAt: entry.addedAt ?? Date.now(),
  };
  const customGifs = [nextEntry, ...prefs.customGifs.filter((item) => item.url !== url)].slice(
    0,
    MAX_CUSTOM_GIFS,
  );
  return { ...prefs, customGifs };
}

export function removeCustomGifFromPrefs(prefs: GifPreferences, idOrUrl: string): GifPreferences {
  return {
    ...prefs,
    customGifs: prefs.customGifs.filter((item) => item.id !== idOrUrl && item.url !== idOrUrl),
  };
}

export function exportCustomGifsJson(prefs: GifPreferences): string {
  return JSON.stringify(
    {
      version: 1,
      gifs: prefs.customGifs.map(({ title, url, previewUrl, stillUrl, pack, tags }) => ({
        title,
        url,
        ...(previewUrl ? { previewUrl } : {}),
        ...(stillUrl ? { stillUrl } : {}),
        ...(pack ? { pack } : {}),
        ...(tags?.length ? { tags } : {}),
      })),
    },
    null,
    2,
  );
}

export function parseCustomGifsImport(rawJson: string): {
  entries: SavedGifEntry[];
  error?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { entries: [], error: "Invalid JSON." };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { gifs?: unknown }).gifs)
      ? (parsed as { gifs: unknown[] }).gifs
      : null;
  if (!list) {
    return { entries: [], error: 'Expected a JSON array or an object with a "gifs" array.' };
  }
  const now = Date.now();
  const entries = normalizeSavedGifList(
    list.map((item, idx) =>
      item && typeof item === "object"
        ? {
            id: `import-${now}-${idx}`,
            addedAt: now,
            ...(item as Record<string, unknown>),
          }
        : item,
    ),
    MAX_CUSTOM_GIFS,
  );
  if (entries.length === 0) {
    return { entries: [], error: "No valid GIF URLs found in the imported JSON." };
  }
  return { entries };
}

const listeners = new Set<() => void>();
let cachedRaw: string | null | undefined;
let cachedSnapshot: GifPreferences = DEFAULT_GIF_PREFERENCES;
let storageBound = false;

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

function ensureStorageListener() {
  if (
    storageBound ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  )
    return;
  storageBound = true;
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === GIF_PREFERENCES_STORAGE_KEY) {
      cachedRaw = undefined;
      notify();
    }
  });
}

export function readGifPreferences(): GifPreferences {
  const store = storage();
  if (!store) return DEFAULT_GIF_PREFERENCES;
  let raw: string | null;
  try {
    raw = store.getItem(GIF_PREFERENCES_STORAGE_KEY);
  } catch {
    return DEFAULT_GIF_PREFERENCES;
  }
  if (raw === cachedRaw) return cachedSnapshot;
  cachedRaw = raw;
  if (!raw) {
    cachedSnapshot = DEFAULT_GIF_PREFERENCES;
    return cachedSnapshot;
  }
  try {
    cachedSnapshot = normalizeGifPreferences(JSON.parse(raw));
  } catch {
    cachedSnapshot = DEFAULT_GIF_PREFERENCES;
  }
  return cachedSnapshot;
}

export function writeGifPreferences(next: GifPreferences): GifPreferences {
  const normalized = normalizeGifPreferences(next);
  const store = storage();
  if (store) {
    try {
      if (isDefaultGifPreferences(normalized)) {
        store.removeItem(GIF_PREFERENCES_STORAGE_KEY);
        cachedRaw = null;
        cachedSnapshot = DEFAULT_GIF_PREFERENCES;
      } else {
        const serialized = JSON.stringify(normalized);
        store.setItem(GIF_PREFERENCES_STORAGE_KEY, serialized);
        cachedRaw = serialized;
        cachedSnapshot = normalized;
      }
    } catch {
      cachedSnapshot = normalized;
    }
  } else {
    cachedSnapshot = normalized;
  }
  notify();
  return cachedSnapshot;
}

export function resetGifPreferences(): GifPreferences {
  return writeGifPreferences(DEFAULT_GIF_PREFERENCES);
}

function subscribe(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useGifPreferences(): [
  GifPreferences,
  (next: GifPreferences | ((current: GifPreferences) => GifPreferences)) => void,
] {
  const prefs = useSyncExternalStore(subscribe, readGifPreferences, readGifPreferences);
  const update = (next: GifPreferences | ((current: GifPreferences) => GifPreferences)) => {
    const resolved = typeof next === "function" ? next(readGifPreferences()) : next;
    writeGifPreferences(resolved);
  };
  return [prefs, update];
}
