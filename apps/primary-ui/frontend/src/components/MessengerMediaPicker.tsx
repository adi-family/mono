import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Clock,
  ImagePlay,
  Search,
  SlidersHorizontal,
  Smile,
  Sticker as StickerIcon,
  X,
} from "lucide-react";

import { cn } from "@design-system/ui";

import type { GifItem } from "../lib/chat-gifs";
import { handleRovingFocusKeyDown, useFocusTrap } from "../lib/focus";
import type { GifSendBehavior } from "../lib/gif-preferences";
import { GifPickerContent } from "./GifPickerPanel";

import {
  EMOJI_CATEGORIES,
  STICKER_PACKS,
  filterEmojis,
  filterStickers,
  getStickerById,
  loadRecentEmojis,
  loadRecentStickerIds,
  recordRecentEmoji,
  recordRecentStickerId,
  type EmojiCategoryId,
  type MessengerSticker,
  type StickerPackId,
} from "../lib/messenger-stickers";

/**
 * Die-cut sticker artwork used both in the picker grid (`compact`) and in chat messages (`message`).
 */
export const MessengerStickerGraphic = memo(function MessengerStickerGraphic({
  sticker,
  size = "message",
}: {
  sticker: MessengerSticker;
  size?: "compact" | "message";
}) {
  const isCompact = size === "compact";

  if (sticker.kind === "mascot") {
    return (
      <div
        className={cn(
          "relative flex flex-col items-center justify-end overflow-visible select-none",
          isCompact ? "size-20" : "size-32 sm:size-36",
        )}
      >
        <div
          className={cn(
            "relative flex items-center justify-center overflow-hidden rounded-3xl border-[3px] border-white shadow-md dark:border-zinc-900",
            isCompact ? "size-17" : "size-28 sm:size-32",
          )}
          style={{
            background: `linear-gradient(145deg, ${sticker.bgFrom}, ${sticker.bgTo})`,
          }}
        >
          {sticker.imageSrc ? (
            <img
              src={sticker.imageSrc}
              alt={sticker.label}
              loading="lazy"
              decoding="async"
              draggable={false}
              className="size-full object-cover"
            />
          ) : (
            <span className={isCompact ? "text-3xl" : "text-5xl"} aria-hidden="true">
              {sticker.emoji}
            </span>
          )}
          <span
            aria-hidden="true"
            className={cn(
              "absolute top-1 right-1 drop-shadow-sm",
              isCompact ? "text-sm" : "text-xl",
            )}
          >
            {sticker.emoji}
          </span>
        </div>
        <span
          className={cn(
            "relative -mt-3 max-w-full truncate rounded-full border-2 border-white font-extrabold tracking-wide text-white uppercase shadow-sm dark:border-zinc-900",
            isCompact
              ? "px-2 py-0.5 text-[9px] leading-tight"
              : "px-3 py-0.5 text-[11px] leading-4",
          )}
          style={{ backgroundColor: sticker.badgeBg }}
        >
          {sticker.caption}
        </span>
      </div>
    );
  }

  // Die-cut Vibe badge sticker
  return (
    <div
      className={cn(
        "relative flex flex-col items-center justify-center rounded-3xl border-[3px] border-white text-white shadow-md select-none dark:border-zinc-900",
        isCompact ? "size-18 gap-0.5 p-1.5" : "size-30 gap-1 p-3 sm:size-34",
      )}
      style={{
        background: `linear-gradient(145deg, ${sticker.accentFrom}, ${sticker.accentTo})`,
      }}
    >
      <span
        aria-hidden="true"
        className={cn(
          "leading-none drop-shadow-sm",
          isCompact ? "text-3xl" : "text-5xl sm:text-[54px]",
        )}
      >
        {sticker.emoji}
      </span>
      <span
        className={cn(
          "max-w-full truncate rounded-full bg-black/25 font-extrabold tracking-wider text-white uppercase backdrop-blur-[2px]",
          isCompact
            ? "px-1.5 py-0.5 text-[8.5px] leading-tight"
            : "px-2.5 py-0.5 text-[11px] leading-4",
        )}
      >
        {sticker.badgeText}
      </span>
    </div>
  );
});

/** Full-size sticker rendered inside a messenger message bubble/row. */
export const MessengerStickerView = memo(function MessengerStickerView({
  sticker,
}: {
  sticker: MessengerSticker;
}) {
  return (
    <div
      data-slot="messenger-sticker"
      data-sticker-id={sticker.id}
      role="img"
      aria-label={`Sticker: ${sticker.label}`}
      title={`${sticker.emoji} ${sticker.label}`}
      className="my-1 inline-flex cursor-default transition-transform duration-150 hover:scale-105"
    >
      <MessengerStickerGraphic sticker={sticker} size="message" />
    </div>
  );
});

export type MessengerMediaPickerTab = "emoji" | "stickers" | "gifs";

export function MessengerMediaPicker({
  open,
  initialTab = "emoji",
  gifsEnabled = false,
  onClose,
  onSelectEmoji,
  onSelectSticker,
  onSelectGif,
  triggerRef,
  source,
}: {
  open: boolean;
  initialTab?: MessengerMediaPickerTab;
  gifsEnabled?: boolean;
  onClose: () => void;
  onSelectEmoji: (emoji: string) => void;
  onSelectSticker: (sticker: MessengerSticker) => void;
  onSelectGif?: (gif: GifItem, mode: GifSendBehavior) => void;
  triggerRef?: React.RefObject<HTMLElement | null>;
  source?: string;
}) {
  const showGifsTab = gifsEnabled && Boolean(onSelectGif);
  const [tab, setTab] = useState<MessengerMediaPickerTab>(() =>
    initialTab === "gifs" && !showGifsTab ? "emoji" : initialTab,
  );
  const [query, setQuery] = useState("");
  const [gifQuickSettings, setGifQuickSettings] = useState(false);
  const [emojiCategory, setEmojiCategory] = useState<EmojiCategoryId | "recent">("smiles");
  const [stickerPack, setStickerPack] = useState<StickerPackId | "all" | "recent">("all");
  const [recentEmojis, setRecentEmojis] = useState<string[]>(() => loadRecentEmojis());
  const [recentStickerIds, setRecentStickerIds] = useState<string[]>(() => loadRecentStickerIds());

  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setGifQuickSettings(false);
      return;
    }
    setTab(initialTab === "gifs" && !showGifsTab ? "emoji" : initialTab);
    setQuery("");
  }, [open, initialTab, showGifsTab]);

  useEffect(() => {
    if (!showGifsTab && tab === "gifs") {
      setTab("emoji");
      setGifQuickSettings(false);
    }
  }, [showGifsTab, tab]);

  // Convert vertical mouse-wheel scrolling into horizontal scrolling on category/pack strips
  // using a non-passive listener so the underlying chat doesn't scroll along with it.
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

  useFocusTrap(panelRef, open, {
    initialFocusRef: searchRef,
    restoreFocusTo: triggerRef,
  });

  useEffect(() => {
    if (!open) return;
    setRecentEmojis(loadRecentEmojis());
    setRecentStickerIds(loadRecentStickerIds());
  }, [open]);

  useEffect(() => {
    if (!open) return;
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

  const visibleEmojis = useMemo(() => {
    if (query.trim()) {
      return filterEmojis(query).map((item) => ({ emoji: item.emoji, name: item.name }));
    }
    if (emojiCategory === "recent") {
      return recentEmojis.map((emoji) => ({ emoji, name: emoji }));
    }
    return filterEmojis("", emojiCategory).map((item) => ({ emoji: item.emoji, name: item.name }));
  }, [query, emojiCategory, recentEmojis]);

  const visibleStickers = useMemo(() => {
    if (query.trim()) {
      return filterStickers(query);
    }
    if (stickerPack === "recent") {
      return recentStickerIds
        .map((id) => getStickerById(id))
        .filter((s): s is MessengerSticker => s !== undefined);
    }
    return filterStickers("", stickerPack === "all" ? undefined : stickerPack);
  }, [query, stickerPack, recentStickerIds]);

  if (!open) return null;

  return (
    <div
      ref={panelRef}
      role="dialog"
      aria-label={showGifsTab ? "Emoji, stickers, and GIFs" : "Emoji and stickers"}
      data-slot="messenger-media-picker"
      className="bg-popover text-popover-foreground border-border absolute bottom-full left-0 z-40 mb-2 flex w-[min(360px,calc(100vw-2rem))] flex-col overflow-hidden rounded-xl border shadow-xl"
    >
      {/* Top tab switcher */}
      <div className="border-border/70 flex items-center justify-between gap-2 border-b px-2.5 py-2">
        <div
          role="tablist"
          aria-label="Media kind"
          className="bg-muted/70 flex rounded-lg p-0.5"
          onKeyDown={(event) => {
            const tabs = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'),
            );
            const kinds: readonly MessengerMediaPickerTab[] = showGifsTab
              ? ["emoji", "stickers", "gifs"]
              : ["emoji", "stickers"];
            handleRovingFocusKeyDown(event, tabs, {
              orientation: "horizontal",
              onSelectIndex: (idx) => {
                const next = kinds[idx];
                if (next) {
                  setTab(next);
                  setQuery("");
                  setGifQuickSettings(false);
                }
              },
            });
          }}
        >
          <button
            type="button"
            role="tab"
            tabIndex={tab === "emoji" ? 0 : -1}
            aria-selected={tab === "emoji"}
            className={cn(
              "focus-visible:ring-ring inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2",
              tab === "emoji"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => {
              setTab("emoji");
              setQuery("");
              setGifQuickSettings(false);
            }}
          >
            <Smile aria-hidden="true" className="size-3.5" />
            <span>Emoji</span>
          </button>
          <button
            type="button"
            role="tab"
            tabIndex={tab === "stickers" ? 0 : -1}
            aria-selected={tab === "stickers"}
            className={cn(
              "focus-visible:ring-ring inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2",
              tab === "stickers"
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => {
              setTab("stickers");
              setQuery("");
              setGifQuickSettings(false);
            }}
          >
            <StickerIcon aria-hidden="true" className="size-3.5" />
            <span>Stickers</span>
          </button>
          {showGifsTab && (
            <button
              type="button"
              role="tab"
              tabIndex={tab === "gifs" ? 0 : -1}
              aria-selected={tab === "gifs"}
              data-slot="messenger-media-tab-gifs"
              className={cn(
                "focus-visible:ring-ring inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2",
                tab === "gifs"
                  ? "bg-background text-foreground shadow-xs"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => {
                setTab("gifs");
                setQuery("");
              }}
            >
              <ImagePlay aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
              <span>GIFs</span>
            </button>
          )}
        </div>

        <div className="flex items-center gap-1">
          {tab === "gifs" && showGifsTab && (
            <button
              type="button"
              aria-label="Customize GIF settings"
              title="Customize GIF settings"
              aria-pressed={gifQuickSettings}
              data-slot="gif-picker-settings-toggle"
              className={cn(
                "flex size-6 cursor-pointer items-center justify-center rounded-md transition-colors",
                gifQuickSettings
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground",
              )}
              onClick={() => setGifQuickSettings((v) => !v)}
            >
              <SlidersHorizontal aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            </button>
          )}
          <button
            type="button"
            aria-label="Close picker"
            className="text-muted-foreground hover:bg-accent hover:text-foreground flex size-6 items-center justify-center rounded-md transition-colors"
            onClick={onClose}
          >
            <X aria-hidden="true" className="size-3.5" />
          </button>
        </div>
      </div>

      {tab === "gifs" && showGifsTab && onSelectGif ? (
        <GifPickerContent
          query={query}
          onQueryChange={setQuery}
          searchInputRef={searchRef}
          onSelectGif={onSelectGif}
          onClose={onClose}
          source={source}
          showQuickSettings={gifQuickSettings}
          onToggleQuickSettings={() => setGifQuickSettings((v) => !v)}
        />
      ) : (
        <>
          {/* Search bar */}
          <div className="border-border/60 border-b px-2.5 py-1.5">
            <div className="relative">
              <Search
                aria-hidden="true"
                className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
              />
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={tab === "emoji" ? "Search emoji…" : "Search stickers…"}
                aria-label={tab === "emoji" ? "Search emoji" : "Search stickers"}
                className="bg-muted/50 text-foreground placeholder:text-muted-foreground focus:ring-ring h-7 w-full rounded-md pr-2 pl-7 text-xs outline-none focus:ring-1"
              />
            </div>
          </div>

          {/* Category / pack strip (hidden while searching) */}
          {!query.trim() && tab === "emoji" && (
            <div
              ref={bindHorizontalWheel}
              role="tablist"
              aria-label="Emoji categories"
              className="border-border/60 flex min-w-0 items-center gap-1 overflow-x-auto overscroll-x-contain border-b px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              onKeyDown={(event) => {
                const tabs = Array.from(
                  event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'),
                );
                const ids: Array<EmojiCategoryId | "recent"> = [
                  ...(recentEmojis.length > 0 ? (["recent"] as const) : []),
                  ...EMOJI_CATEGORIES.map((c) => c.id),
                ];
                handleRovingFocusKeyDown(event, tabs, {
                  orientation: "horizontal",
                  onSelectIndex: (idx) => {
                    const next = ids[idx];
                    if (next) setEmojiCategory(next);
                    tabs[idx]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                  },
                });
              }}
            >
              {recentEmojis.length > 0 && (
                <button
                  type="button"
                  role="tab"
                  tabIndex={emojiCategory === "recent" ? 0 : -1}
                  title="Recent"
                  aria-label="Recent emoji"
                  aria-selected={emojiCategory === "recent"}
                  className={cn(
                    "focus-visible:ring-ring flex h-7 shrink-0 items-center justify-center rounded-md px-2 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
                    emojiCategory === "recent"
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                  onClick={(event) => {
                    setEmojiCategory("recent");
                    event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                  }}
                >
                  <Clock aria-hidden="true" className="size-3.5" />
                </button>
              )}
              {EMOJI_CATEGORIES.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  tabIndex={emojiCategory === cat.id ? 0 : -1}
                  title={cat.label}
                  aria-label={cat.label}
                  aria-selected={emojiCategory === cat.id}
                  className={cn(
                    "focus-visible:ring-ring flex h-7 shrink-0 items-center justify-center gap-1 rounded-md px-2 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
                    emojiCategory === cat.id
                      ? "bg-accent text-foreground font-medium"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                  onClick={(event) => {
                    setEmojiCategory(cat.id);
                    event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                  }}
                >
                  <span aria-hidden="true" className="text-sm leading-none">
                    {cat.icon}
                  </span>
                  <span className="hidden text-[11px] sm:inline">{cat.label}</span>
                </button>
              ))}
            </div>
          )}

          {!query.trim() && tab === "stickers" && (
            <div
              ref={bindHorizontalWheel}
              role="tablist"
              aria-label="Sticker packs"
              className="border-border/60 flex min-w-0 items-center gap-1 overflow-x-auto overscroll-x-contain border-b px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              onKeyDown={(event) => {
                const tabs = Array.from(
                  event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'),
                );
                const ids: Array<StickerPackId | "all" | "recent"> = [
                  ...(recentStickerIds.length > 0 ? (["recent"] as const) : []),
                  "all",
                  ...STICKER_PACKS.map((p) => p.id),
                ];
                handleRovingFocusKeyDown(event, tabs, {
                  orientation: "horizontal",
                  onSelectIndex: (idx) => {
                    const next = ids[idx];
                    if (next) setStickerPack(next);
                    tabs[idx]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                  },
                });
              }}
            >
              {recentStickerIds.length > 0 && (
                <button
                  type="button"
                  role="tab"
                  tabIndex={stickerPack === "recent" ? 0 : -1}
                  title="Recent stickers"
                  aria-label="Recent stickers"
                  aria-selected={stickerPack === "recent"}
                  className={cn(
                    "focus-visible:ring-ring flex h-7 shrink-0 items-center justify-center rounded-md px-2 text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
                    stickerPack === "recent"
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                  onClick={(event) => {
                    setStickerPack("recent");
                    event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                  }}
                >
                  <Clock aria-hidden="true" className="size-3.5" />
                </button>
              )}
              <button
                type="button"
                role="tab"
                tabIndex={stickerPack === "all" ? 0 : -1}
                aria-selected={stickerPack === "all"}
                className={cn(
                  "focus-visible:ring-ring h-7 shrink-0 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
                  stickerPack === "all"
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                )}
                onClick={(event) => {
                  setStickerPack("all");
                  event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                }}
              >
                All
              </button>
              {STICKER_PACKS.map((pack) => (
                <button
                  key={pack.id}
                  type="button"
                  role="tab"
                  tabIndex={stickerPack === pack.id ? 0 : -1}
                  aria-selected={stickerPack === pack.id}
                  className={cn(
                    "focus-visible:ring-ring flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2",
                    stickerPack === pack.id
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                  )}
                  onClick={(event) => {
                    setStickerPack(pack.id);
                    event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                  }}
                >
                  <span aria-hidden="true">{pack.icon}</span>
                  <span>{pack.label}</span>
                </button>
              ))}
            </div>
          )}

          {/* Picker body */}
          <div className="h-64 overflow-y-auto p-2">
            {tab === "emoji" ? (
              visibleEmojis.length === 0 ? (
                <p className="text-muted-foreground py-12 text-center text-xs">
                  No matching emoji.
                </p>
              ) : (
                <div className="grid grid-cols-8 gap-0.5">
                  {visibleEmojis.map((item) => (
                    <button
                      key={item.emoji}
                      type="button"
                      title={item.name}
                      aria-label={`Insert ${item.name}`}
                      data-slot="messenger-emoji-option"
                      className="hover:bg-accent focus-visible:ring-ring flex size-9 items-center justify-center rounded-lg text-xl leading-none transition-transform outline-none hover:scale-115 focus-visible:ring-2"
                      onClick={() => {
                        setRecentEmojis(recordRecentEmoji(item.emoji));
                        onSelectEmoji(item.emoji);
                      }}
                    >
                      {item.emoji}
                    </button>
                  ))}
                </div>
              )
            ) : visibleStickers.length === 0 ? (
              <p className="text-muted-foreground py-12 text-center text-xs">
                No matching stickers.
              </p>
            ) : (
              <div className="grid grid-cols-3 gap-2">
                {visibleStickers.map((sticker) => (
                  <button
                    key={sticker.id}
                    type="button"
                    title={`Send ${sticker.label} sticker`}
                    aria-label={`Send ${sticker.label} sticker`}
                    data-slot="messenger-sticker-option"
                    data-sticker-id={sticker.id}
                    className="hover:bg-accent/60 focus-visible:ring-ring flex flex-col items-center justify-center rounded-xl p-1.5 transition-transform outline-none hover:scale-105 focus-visible:ring-2"
                    onClick={() => {
                      setRecentStickerIds(recordRecentStickerId(sticker.id));
                      onSelectSticker(sticker);
                      onClose();
                    }}
                  >
                    <MessengerStickerGraphic sticker={sticker} size="compact" />
                  </button>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
