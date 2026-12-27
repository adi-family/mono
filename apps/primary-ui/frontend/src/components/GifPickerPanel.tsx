import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Clock,
  EyeOff,
  Globe,
  ImagePlay,
  LoaderCircle,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Link } from "react-router-dom";

import { cn } from "@design-system/ui";

import { attachmentUrl, uploadImage } from "../lib/app-chat";
import {
  BUILTIN_GIF_PACKS,
  BUILTIN_GIFS,
  filterLocalGifs,
  savedEntryToGifItem,
  searchProviderGifs,
  type GifItem,
  type GifSearchResult,
} from "../lib/chat-gifs";
import { handleRovingFocusKeyDown, useFocusTrap } from "../lib/focus";
import {
  addCustomGifToPrefs,
  isFavoriteGif,
  isSafeGifUrl,
  recordRecentGifInPrefs,
  removeCustomGifFromPrefs,
  toggleFavoriteGifInPrefs,
  useGifPreferences,
  type GifAutoplayMode,
  type GifPickerColumns,
  type GifProviderKind,
  type GifSendBehavior,
  type GifSizePreset,
} from "../lib/gif-preferences";

type GifViewCategory = "all" | "provider" | "recent" | "favorites" | "custom" | string;

const AUTOPLAY_OPTIONS: readonly { value: GifAutoplayMode; label: string }[] = [
  { value: "always", label: "Auto" },
  { value: "hover", label: "Hover" },
  { value: "click", label: "Click" },
  { value: "system", label: "System" },
];

const SIZE_OPTIONS: readonly { value: Exclude<GifSizePreset, "custom">; label: string }[] = [
  { value: "compact", label: "S" },
  { value: "medium", label: "M" },
  { value: "large", label: "L" },
  { value: "xl", label: "XL" },
];

const SEND_BEHAVIOR_OPTIONS: readonly { value: GifSendBehavior; label: string }[] = [
  { value: "send", label: "Send now" },
  { value: "insert", label: "Insert draft" },
];

const PROVIDER_OPTIONS: readonly { value: GifProviderKind; label: string }[] = [
  { value: "builtin", label: "Local" },
  { value: "klipy", label: "Klipy" },
  { value: "giphy", label: "GIPHY" },
  { value: "custom", label: "Custom" },
];

export interface GifPickerContentProps {
  query: string;
  onQueryChange: (next: string) => void;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  onSelectGif: (gif: GifItem, mode: GifSendBehavior) => void;
  onClose: () => void;
  source?: string;
  /** Optional external header slot toggle for inline quick customization. */
  showQuickSettings?: boolean;
  onToggleQuickSettings?: () => void;
}

export function GifPickerContent({
  query,
  onQueryChange,
  searchInputRef,
  onSelectGif,
  onClose,
  source,
  showQuickSettings = false,
  onToggleQuickSettings,
}: GifPickerContentProps) {
  const [prefs, setPrefs] = useGifPreferences();
  const hasExternalProvider = prefs.provider !== "builtin";
  const [category, setCategory] = useState<GifViewCategory>(() =>
    hasExternalProvider ? "provider" : "all",
  );
  const [showAddForm, setShowAddForm] = useState(false);
  const [newUrl, setNewUrl] = useState("");
  const [newTitle, setNewTitle] = useState("");
  const [newTags, setNewTags] = useState("");
  const [addError, setAddError] = useState("");
  const [uploading, setUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [remoteResult, setRemoteResult] = useState<GifSearchResult | null>(null);
  const [loadingRemote, setLoadingRemote] = useState(false);

  // Switch to provider tab automatically when user activates an external provider.
  useEffect(() => {
    if (prefs.provider === "builtin" && category === "provider") {
      setCategory("all");
    }
  }, [prefs.provider, category]);

  const bindHorizontalWheel = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && el.scrollWidth > el.clientWidth) {
        event.preventDefault();
        el.scrollLeft += event.deltaY;
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const shouldQueryExternal =
    hasExternalProvider && (category === "provider" || Boolean(query.trim()));

  useEffect(() => {
    if (!shouldQueryExternal) {
      setLoadingRemote(false);
      return;
    }
    const controller = new AbortController();
    setLoadingRemote(true);
    const timer = window.setTimeout(
      () => {
        void searchProviderGifs(query, prefs, controller.signal)
          .then((result) => {
            if (!controller.signal.aborted) {
              setRemoteResult(result);
              setLoadingRemote(false);
            }
          })
          .catch(() => {
            if (!controller.signal.aborted) {
              setLoadingRemote(false);
            }
          });
      },
      query.trim() ? 240 : 0,
    );

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    shouldQueryExternal,
    query,
    prefs.provider,
    prefs.klipyApiKey,
    prefs.giphyApiKey,
    prefs.customSearchUrl,
    prefs.customTrendingUrl,
    prefs.customAuthHeader,
    prefs.rating,
    prefs.resultLimit,
  ]);

  const customItems = useMemo(
    () => prefs.customGifs.map((entry) => savedEntryToGifItem(entry, "custom")),
    [prefs.customGifs],
  );
  const favoriteItems = useMemo(
    () => prefs.favorites.map((entry) => savedEntryToGifItem(entry, "custom")),
    [prefs.favorites],
  );
  const recentItems = useMemo(
    () => prefs.recentGifs.map((entry) => savedEntryToGifItem(entry, "custom")),
    [prefs.recentGifs],
  );

  const localPool = useMemo<GifItem[]>(
    () => [...customItems, ...(prefs.includeBuiltIn ? BUILTIN_GIFS : [])],
    [customItems, prefs.includeBuiltIn],
  );

  const visibleGifs = useMemo<GifItem[]>(() => {
    const trimmed = query.trim();
    if (shouldQueryExternal) {
      const remote = remoteResult?.items ?? [];
      if (trimmed) {
        const localMatches = filterLocalGifs(localPool, trimmed);
        const seen = new Set(remote.map((item) => item.url));
        return [...remote, ...localMatches.filter((item) => !seen.has(item.url))];
      }
      return remote;
    }
    if (trimmed) {
      return filterLocalGifs(localPool, trimmed);
    }
    if (category === "recent") return recentItems;
    if (category === "favorites") return favoriteItems;
    if (category === "custom") return customItems;
    if (category === "all") return localPool;
    return filterLocalGifs(localPool, "", category);
  }, [
    shouldQueryExternal,
    remoteResult,
    query,
    localPool,
    category,
    recentItems,
    favoriteItems,
    customItems,
  ]);

  const pickGif = (gif: GifItem) => {
    setPrefs((current) =>
      recordRecentGifInPrefs(current, {
        id: gif.id,
        title: gif.title,
        url: gif.url,
        ...(gif.previewUrl ? { previewUrl: gif.previewUrl } : {}),
        ...(gif.stillUrl ? { stillUrl: gif.stillUrl } : {}),
      }),
    );
    onSelectGif(gif, prefs.sendBehavior);
    onClose();
  };

  const handleAddCustomSubmit = (sendAfter: boolean) => {
    const trimmedUrl = newUrl.trim();
    if (!isSafeGifUrl(trimmedUrl)) {
      setAddError("Enter a valid http(s) or local /assets/ GIF URL.");
      return;
    }
    const title = newTitle.trim() || "Custom GIF";
    const tags = newTags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    setPrefs((current) =>
      addCustomGifToPrefs(current, {
        title,
        url: trimmedUrl,
        pack: "custom",
        tags,
      }),
    );
    setAddError("");
    setNewUrl("");
    setNewTitle("");
    setNewTags("");
    setShowAddForm(false);
    setCategory("custom");
    if (sendAfter) {
      pickGif({ id: trimmedUrl, title, url: trimmedUrl, source: "custom" });
    }
  };

  const handleUploadGifFile = async (file: File) => {
    setUploading(true);
    setAddError("");
    try {
      const uploaded = await uploadImage(file, source);
      const url = attachmentUrl(uploaded.id, source);
      const title =
        newTitle.trim() ||
        file.name
          .replace(/\.[^.]+$/, "")
          .replace(/[-_]+/g, " ")
          .trim() ||
        "Uploaded GIF";
      setPrefs((current) =>
        addCustomGifToPrefs(current, {
          title,
          url,
          pack: "custom",
          tags: newTags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
        }),
      );
      setNewTitle("");
      setNewTags("");
      setShowAddForm(false);
      setCategory("custom");
    } catch (err) {
      setAddError(err instanceof Error ? err.message : "Could not upload GIF.");
    } finally {
      setUploading(false);
    }
  };

  const gridColsClass =
    prefs.pickerColumns === 4
      ? "grid-cols-4"
      : prefs.pickerColumns === 3
        ? "grid-cols-3"
        : "grid-cols-2";

  if (showQuickSettings) {
    return (
      <div
        data-slot="gif-quick-settings"
        className="flex h-74 flex-col justify-between overflow-y-auto p-3 text-xs"
      >
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-foreground font-medium">GIF settings</span>
            {onToggleQuickSettings && (
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground text-[11px] underline underline-offset-2"
                onClick={onToggleQuickSettings}
              >
                Back to GIFs
              </button>
            )}
          </div>

          <div className="space-y-1">
            <div className="text-muted-foreground text-[11px]">Playback</div>
            <div className="bg-muted grid grid-cols-4 rounded-lg p-0.5">
              {AUTOPLAY_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setPrefs((c) => ({ ...c, autoplay: opt.value }))}
                  className={cn(
                    "cursor-pointer rounded-md py-1 text-[11px] transition-colors",
                    prefs.autoplay === opt.value
                      ? "bg-background text-foreground font-medium shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <div className="text-muted-foreground text-[11px]">Display size</div>
              <div className="bg-muted grid grid-cols-4 rounded-lg p-0.5">
                {SIZE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setPrefs((c) => ({ ...c, size: opt.value }))}
                    className={cn(
                      "cursor-pointer rounded-md py-1 text-[11px] transition-colors",
                      prefs.size === opt.value
                        ? "bg-background text-foreground font-medium shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-muted-foreground text-[11px]">Picker columns</div>
              <div className="bg-muted grid grid-cols-3 rounded-lg p-0.5">
                {([2, 3, 4] as const satisfies readonly GifPickerColumns[]).map((cols) => (
                  <button
                    key={cols}
                    type="button"
                    onClick={() => setPrefs((c) => ({ ...c, pickerColumns: cols }))}
                    className={cn(
                      "cursor-pointer rounded-md py-1 text-[11px] tabular-nums transition-colors",
                      prefs.pickerColumns === cols
                        ? "bg-background text-foreground font-medium shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {cols}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="space-y-1">
            <div className="text-muted-foreground text-[11px]">When clicking a GIF</div>
            <div className="bg-muted grid grid-cols-2 rounded-lg p-0.5">
              {SEND_BEHAVIOR_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setPrefs((c) => ({ ...c, sendBehavior: opt.value }))}
                  className={cn(
                    "cursor-pointer rounded-md py-1 text-[11px] transition-colors",
                    prefs.sendBehavior === opt.value
                      ? "bg-background text-foreground font-medium shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <div className="text-muted-foreground text-[11px]">Search source</div>
            <div className="bg-muted grid grid-cols-4 rounded-lg p-0.5">
              {PROVIDER_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setPrefs((c) => ({ ...c, provider: opt.value }))}
                  className={cn(
                    "cursor-pointer rounded-md py-1 text-[11px] transition-colors",
                    prefs.provider === opt.value
                      ? "bg-background text-foreground font-medium shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="border-border/60 mt-3 flex items-center justify-between gap-2 border-t pt-2.5">
          <Link
            to="/settings/preferences#gifs"
            onClick={onClose}
            className="text-foreground hover:underline text-[11px] font-medium"
          >
            All GIF settings…
          </Link>
          <button
            type="button"
            data-slot="gif-quick-disable"
            onClick={() => {
              setPrefs((c) => ({ ...c, enabled: false }));
              onClose();
            }}
            className="text-destructive hover:bg-destructive/10 inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors"
          >
            <EyeOff aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            <span>Disable GIFs</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
      {/* Search bar + add custom toggle */}
      <div className="border-border/60 flex items-center gap-1.5 border-b px-2.5 py-1.5">
        <div className="relative flex-1">
          <Search
            aria-hidden="true"
            strokeWidth={1.5}
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
          />
          <input
            ref={searchInputRef}
            type="search"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder={
              prefs.provider === "klipy"
                ? "Search Klipy GIFs…"
                : prefs.provider === "giphy"
                  ? "Search GIPHY…"
                  : prefs.provider === "custom"
                    ? "Search custom GIF API…"
                    : "Search GIFs or paste URL…"
            }
            aria-label="Search GIFs"
            className="bg-muted/50 text-foreground placeholder:text-muted-foreground focus:ring-ring h-7 w-full rounded-md pr-2 pl-7 text-xs outline-none focus:ring-1"
          />
        </div>
        <button
          type="button"
          title="Add custom GIF by URL or upload"
          aria-label="Add custom GIF"
          aria-expanded={showAddForm}
          data-slot="gif-add-toggle"
          className={cn(
            "focus-visible:ring-ring flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2",
            showAddForm
              ? "bg-accent text-foreground"
              : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
          )}
          onClick={() => {
            setShowAddForm((open) => !open);
            setAddError("");
          }}
        >
          <Plus aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
        </button>
      </div>

      {/* Inline add custom GIF form */}
      {showAddForm && (
        <div
          data-slot="gif-add-form"
          className="border-border/60 bg-muted/25 space-y-2 border-b px-2.5 py-2 text-xs"
        >
          <input
            type="url"
            value={newUrl}
            onChange={(event) => {
              setNewUrl(event.target.value);
              setAddError("");
            }}
            placeholder="Paste GIF URL (https://…/funny.gif)"
            aria-label="GIF URL"
            className="bg-background border-border/80 text-foreground placeholder:text-muted-foreground focus:ring-ring h-7 w-full rounded-md border px-2 text-xs outline-none focus:ring-1"
          />
          <div className="flex gap-1.5">
            <input
              type="text"
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
              placeholder="Title (optional)"
              aria-label="GIF title"
              className="bg-background border-border/80 text-foreground placeholder:text-muted-foreground focus:ring-ring h-7 min-w-0 flex-1 rounded-md border px-2 text-xs outline-none focus:ring-1"
            />
            <input
              type="text"
              value={newTags}
              onChange={(event) => setNewTags(event.target.value)}
              placeholder="Tags (a, b)"
              aria-label="GIF tags"
              className="bg-background border-border/80 text-foreground placeholder:text-muted-foreground focus:ring-ring h-7 w-24 rounded-md border px-2 text-xs outline-none focus:ring-1"
            />
          </div>
          {addError && (
            <p role="alert" className="text-destructive text-[11px]">
              {addError}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex items-center gap-1">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/gif,image/webp"
                className="hidden"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) void handleUploadGifFile(file);
                }}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="bg-background border-border/80 text-foreground hover:bg-accent inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] font-medium disabled:opacity-50"
              >
                {uploading ? (
                  <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
                ) : (
                  <Upload aria-hidden="true" strokeWidth={1.5} className="size-3" />
                )}
                <span>Upload</span>
              </button>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!newUrl.trim()}
                onClick={() => handleAddCustomSubmit(false)}
                className="bg-background border-border/80 text-foreground hover:bg-accent h-6.5 cursor-pointer rounded-md border px-2 text-[11px] font-medium disabled:opacity-50"
              >
                Save
              </button>
              <button
                type="button"
                disabled={!newUrl.trim()}
                onClick={() => handleAddCustomSubmit(true)}
                className="bg-foreground text-background hover:opacity-90 h-6.5 cursor-pointer rounded-md px-2 text-[11px] font-medium disabled:opacity-50"
              >
                Save & send
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Category strip (hidden while searching) */}
      {!query.trim() && (
        <div
          ref={bindHorizontalWheel}
          role="tablist"
          aria-label="GIF categories"
          className="border-border/60 flex min-w-0 items-center gap-1 overflow-x-auto overscroll-x-contain border-b px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          onKeyDown={(event) => {
            const tabs = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'),
            );
            handleRovingFocusKeyDown(event, tabs, {
              orientation: "horizontal",
              onSelectIndex: (idx) => {
                tabs[idx]?.click();
                tabs[idx]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
              },
            });
          }}
        >
          {hasExternalProvider && (
            <button
              type="button"
              role="tab"
              tabIndex={category === "provider" ? 0 : -1}
              aria-selected={category === "provider"}
              className={cn(
                "focus-visible:ring-ring flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
                category === "provider"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
              onClick={() => setCategory("provider")}
            >
              <Globe aria-hidden="true" strokeWidth={1.5} className="size-3" />
              <span>
                {prefs.provider === "klipy"
                  ? "Klipy"
                  : prefs.provider === "giphy"
                    ? "GIPHY"
                    : "API"}
              </span>
            </button>
          )}
          {recentItems.length > 0 && (
            <button
              type="button"
              role="tab"
              tabIndex={category === "recent" ? 0 : -1}
              title="Recent GIFs"
              aria-label="Recent GIFs"
              aria-selected={category === "recent"}
              className={cn(
                "focus-visible:ring-ring flex h-7 shrink-0 items-center justify-center rounded-md px-2 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
                category === "recent"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
              onClick={() => setCategory("recent")}
            >
              <Clock aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            </button>
          )}
          {favoriteItems.length > 0 && (
            <button
              type="button"
              role="tab"
              tabIndex={category === "favorites" ? 0 : -1}
              title="Favorite GIFs"
              aria-label="Favorite GIFs"
              aria-selected={category === "favorites"}
              className={cn(
                "focus-visible:ring-ring flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
                category === "favorites"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
              onClick={() => setCategory("favorites")}
            >
              <Star aria-hidden="true" strokeWidth={1.5} className="size-3" />
              <span>Saved</span>
            </button>
          )}
          <button
            type="button"
            role="tab"
            tabIndex={category === "all" ? 0 : -1}
            aria-selected={category === "all"}
            className={cn(
              "focus-visible:ring-ring h-7 shrink-0 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
              category === "all"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
            onClick={() => setCategory("all")}
          >
            All
          </button>
          {prefs.includeBuiltIn &&
            BUILTIN_GIF_PACKS.map((pack) => (
              <button
                key={pack.id}
                type="button"
                role="tab"
                tabIndex={category === pack.id ? 0 : -1}
                aria-selected={category === pack.id}
                className={cn(
                  "focus-visible:ring-ring h-7 shrink-0 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
                  category === pack.id
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
                onClick={() => setCategory(pack.id)}
              >
                {pack.label}
              </button>
            ))}
          <button
            type="button"
            role="tab"
            tabIndex={category === "custom" ? 0 : -1}
            aria-selected={category === "custom"}
            className={cn(
              "focus-visible:ring-ring flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
              category === "custom"
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
            )}
            onClick={() => setCategory("custom")}
          >
            <Sparkles aria-hidden="true" strokeWidth={1.5} className="size-3" />
            <span>My GIFs</span>
          </button>
        </div>
      )}

      {/* Instant send pasted URL banner */}
      {isSafeGifUrl(query.trim()) && /^https?:\/\//i.test(query.trim()) && (
        <div className="border-border/60 bg-muted/30 flex items-center justify-between gap-2 border-b px-2.5 py-1.5 text-xs">
          <span className="text-muted-foreground truncate">Direct URL detected</span>
          <button
            type="button"
            className="bg-foreground text-background shrink-0 cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium"
            onClick={() =>
              pickGif({
                id: query.trim(),
                title: "GIF",
                url: query.trim(),
                source: "custom",
              })
            }
          >
            {prefs.sendBehavior === "insert" ? "Insert GIF" : "Send GIF"}
          </button>
        </div>
      )}

      {/* Results body */}
      <div className="h-64 overflow-y-auto p-2">
        {loadingRemote ? (
          <div className="text-muted-foreground flex h-full items-center justify-center gap-2 text-xs">
            <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
            <span>Searching GIFs…</span>
          </div>
        ) : shouldQueryExternal && remoteResult?.error && visibleGifs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs">
            <p className="text-muted-foreground leading-relaxed">{remoteResult.error}</p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Link
                to="/settings/preferences#gifs"
                onClick={onClose}
                className="bg-accent text-foreground rounded-md px-2.5 py-1 text-[11px] font-medium"
              >
                Configure in Preferences
              </Link>
              <button
                type="button"
                className="text-muted-foreground hover:text-foreground cursor-pointer text-[11px] underline underline-offset-2"
                onClick={() => setCategory("all")}
              >
                Browse local pack
              </button>
            </div>
          </div>
        ) : visibleGifs.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center text-xs">
            <p className="text-muted-foreground">
              {category === "custom"
                ? "No custom GIFs saved yet. Click + to add a URL or upload a .gif."
                : "No matching GIFs."}
            </p>
            {category === "custom" && (
              <button
                type="button"
                className="bg-accent text-foreground inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium"
                onClick={() => setShowAddForm(true)}
              >
                <Plus aria-hidden="true" strokeWidth={1.5} className="size-3" />
                <span>Add custom GIF</span>
              </button>
            )}
          </div>
        ) : (
          <div className={cn("grid gap-1.5", gridColsClass)}>
            {visibleGifs.map((gif) => {
              const starred = isFavoriteGif(prefs, gif.url);
              const isCustom = gif.source === "custom" && category === "custom";
              return (
                <div
                  key={`${gif.source}:${gif.id}:${gif.url}`}
                  className="group/tile bg-muted/40 border-border/50 relative overflow-hidden rounded-lg border"
                >
                  <button
                    type="button"
                    title={
                      prefs.sendBehavior === "insert" ? `Insert ${gif.title}` : `Send ${gif.title}`
                    }
                    aria-label={`${prefs.sendBehavior === "insert" ? "Insert" : "Send"} ${gif.title} GIF`}
                    data-slot="gif-picker-option"
                    data-gif-id={gif.id}
                    className="focus-visible:ring-ring block aspect-[4/3] w-full cursor-pointer overflow-hidden outline-none focus-visible:ring-2"
                    onClick={() => pickGif(gif)}
                  >
                    <img
                      src={gif.previewUrl ?? gif.url}
                      alt={gif.title}
                      loading="lazy"
                      decoding="async"
                      draggable={false}
                      className="size-full object-cover transition-transform duration-150 group-hover/tile:scale-103"
                    />
                  </button>
                  <button
                    type="button"
                    aria-label={starred ? `Unstar ${gif.title}` : `Star ${gif.title}`}
                    aria-pressed={starred}
                    onClick={(event) => {
                      event.stopPropagation();
                      setPrefs((current) =>
                        toggleFavoriteGifInPrefs(current, {
                          id: gif.id,
                          title: gif.title,
                          url: gif.url,
                          ...(gif.previewUrl ? { previewUrl: gif.previewUrl } : {}),
                          ...(gif.stillUrl ? { stillUrl: gif.stillUrl } : {}),
                        }),
                      );
                    }}
                    className={cn(
                      "bg-background/85 border-border/70 absolute top-1 right-1 inline-flex size-5.5 cursor-pointer items-center justify-center rounded border backdrop-blur-sm transition-opacity",
                      starred
                        ? "text-amber-500 opacity-100"
                        : "text-foreground opacity-0 group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 pointer-coarse:opacity-100",
                    )}
                  >
                    <Star
                      aria-hidden="true"
                      strokeWidth={1.5}
                      className={cn("size-3", starred && "fill-current")}
                    />
                  </button>
                  {isCustom && (
                    <button
                      type="button"
                      aria-label={`Remove ${gif.title}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        setPrefs((current) => removeCustomGifFromPrefs(current, gif.id));
                      }}
                      className="bg-background/85 border-border/70 text-destructive absolute top-1 left-1 inline-flex size-5.5 cursor-pointer items-center justify-center rounded border opacity-0 backdrop-blur-sm transition-opacity group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 pointer-coarse:opacity-100"
                    >
                      <Trash2 aria-hidden="true" strokeWidth={1.5} className="size-3" />
                    </button>
                  )}
                  <span className="bg-background/80 text-foreground pointer-events-none absolute right-0 bottom-0 left-0 truncate px-1.5 py-0.5 text-[10px] opacity-0 backdrop-blur-xs transition-opacity group-hover/tile:opacity-100">
                    {gif.title}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer status / attribution */}
      <div className="border-border/60 text-muted-foreground flex items-center justify-between gap-2 border-t px-2.5 py-1.5 text-[11px]">
        <span className="truncate">
          {shouldQueryExternal && remoteResult?.attribution
            ? remoteResult.attribution
            : prefs.sendBehavior === "insert"
              ? "Click to insert into draft"
              : "Click to send"}
        </span>
        {onToggleQuickSettings && (
          <button
            type="button"
            data-slot="gif-picker-customize-footer"
            className="hover:text-foreground inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 transition-colors"
            onClick={onToggleQuickSettings}
          >
            <SlidersHorizontal aria-hidden="true" strokeWidth={1.5} className="size-3" />
            <span>Customize</span>
          </button>
        )}
      </div>
    </>
  );
}

/** Standalone GIF picker popover used in Agent chats (and optional standalone triggers). */
export function GifPickerPopover({
  open,
  onClose,
  onSelectGif,
  triggerRef,
  source,
}: {
  open: boolean;
  onClose: () => void;
  onSelectGif: (gif: GifItem, mode: GifSendBehavior) => void;
  triggerRef?: React.RefObject<HTMLElement | null>;
  source?: string;
}) {
  const [query, setQuery] = useState("");
  const [showQuickSettings, setShowQuickSettings] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useFocusTrap(panelRef, open, {
    initialFocusRef: searchRef,
    restoreFocusTo: triggerRef,
  });

  useEffect(() => {
    if (!open) {
      setShowQuickSettings(false);
      return;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (triggerRef?.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, onClose, triggerRef]);

  if (!open) return null;

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label="GIF picker"
      data-slot="gif-picker-popover"
      className="bg-popover text-popover-foreground border-border absolute bottom-full left-0 z-40 mb-2 flex w-[min(360px,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border shadow-xl"
    >
      <div className="border-border/70 flex items-center justify-between gap-2 border-b px-2.5 py-2">
        <div className="flex items-center gap-1.5 text-xs font-medium">
          <ImagePlay aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
          <span>GIFs</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="Customize GIF settings"
            title="Customize GIF settings"
            aria-pressed={showQuickSettings}
            data-slot="gif-picker-settings-toggle"
            className={cn(
              "flex size-6 cursor-pointer items-center justify-center rounded-md transition-colors",
              showQuickSettings
                ? "bg-accent text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
            onClick={() => setShowQuickSettings((v) => !v)}
          >
            <SlidersHorizontal aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
          </button>
          <button
            type="button"
            aria-label="Close GIF picker"
            className="text-muted-foreground hover:bg-accent hover:text-foreground flex size-6 cursor-pointer items-center justify-center rounded-md transition-colors"
            onClick={onClose}
          >
            <X aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
          </button>
        </div>
      </div>

      <GifPickerContent
        query={query}
        onQueryChange={setQuery}
        searchInputRef={searchRef}
        onSelectGif={onSelectGif}
        onClose={onClose}
        source={source}
        showQuickSettings={showQuickSettings}
        onToggleQuickSettings={() => setShowQuickSettings((v) => !v)}
      />
    </div>
  );
}
