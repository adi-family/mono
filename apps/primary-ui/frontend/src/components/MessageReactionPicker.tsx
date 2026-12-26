import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Search, X } from "lucide-react";

import { cn } from "@design-system/ui";

import { handleRovingFocusKeyDown, useFocusTrap } from "../lib/focus";
import {
  EMOJI_CATALOG,
  EMOJI_CATEGORIES,
  filterEmojis,
  loadRecentEmojis,
  recordRecentEmoji,
} from "../lib/messenger-stickers";

export const QUICK_REACTION_EMOJIS: readonly string[] = [
  "👍",
  "❤️",
  "😂",
  "🔥",
  "🎉",
  "👀",
  "🙏",
  "👎",
];

export function MessageReactionPicker({
  activeEmojis,
  placement = "top",
  onSelect,
  onClose,
}: {
  activeEmojis: ReadonlySet<string>;
  placement?: "top" | "bottom";
  onSelect: (emoji: string) => void;
  onClose: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const quickStripRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [recentEmojis] = useState<string[]>(() => loadRecentEmojis());

  useFocusTrap(containerRef, true);

  const quickStrip = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const emoji of QUICK_REACTION_EMOJIS) {
      if (!seen.has(emoji)) {
        seen.add(emoji);
        out.push(emoji);
      }
    }
    return out;
  }, []);

  const searchResults = useMemo(() => (query.trim() ? filterEmojis(query) : null), [query]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !containerRef.current?.contains(event.target)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  useEffect(() => {
    if (expanded) searchInputRef.current?.focus();
  }, [expanded]);

  function pick(emoji: string) {
    recordRecentEmoji(emoji);
    onSelect(emoji);
    onClose();
  }

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-label="Add reaction"
      data-slot="messenger-reaction-picker"
      className={cn(
        "bg-popover/98 border-border/90 text-popover-foreground absolute right-0 z-40 rounded-xl border shadow-lg backdrop-blur-md",
        placement === "bottom" ? "top-full mt-1.5" : "bottom-full mb-1.5",
        expanded ? "w-72 p-2" : "p-1",
      )}
    >
      <div
        ref={quickStripRef}
        className="flex items-center gap-0.5"
        onKeyDown={(event) => {
          const buttons = Array.from(
            quickStripRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [],
          );
          handleRovingFocusKeyDown(event, buttons, { orientation: "horizontal" });
        }}
      >
        {quickStrip.map((emoji) => {
          const active = activeEmojis.has(emoji);
          return (
            <button
              key={emoji}
              type="button"
              aria-label={`React with ${emoji}`}
              aria-pressed={active}
              className={cn(
                "flex size-7 items-center justify-center rounded-lg text-base leading-none transition-transform hover:scale-115 active:scale-95",
                active ? "bg-brand/18 ring-brand/40 ring-1" : "hover:bg-accent",
              )}
              onClick={() => pick(emoji)}
            >
              {emoji}
            </button>
          );
        })}
        <button
          type="button"
          aria-label={expanded ? "Collapse emoji list" : "More emojis"}
          title={expanded ? "Less" : "More emojis"}
          aria-expanded={expanded}
          className="text-muted-foreground hover:bg-accent hover:text-foreground flex size-7 items-center justify-center rounded-lg transition-colors"
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? (
            <X aria-hidden="true" className="size-3.5" />
          ) : (
            <Plus aria-hidden="true" className="size-3.5" />
          )}
        </button>
      </div>

      {expanded && (
        <div className="mt-2 space-y-2 border-t pt-2">
          <div className="relative">
            <Search
              aria-hidden="true"
              className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search emoji…"
              aria-label="Search reaction emoji"
              className="border-input bg-background focus-visible:ring-ring h-7 w-full rounded-md border pr-2 pl-7 text-xs outline-none focus-visible:ring-2"
            />
          </div>

          <div className="max-h-48 space-y-2 overflow-y-auto pr-0.5">
            {searchResults ? (
              searchResults.length > 0 ? (
                <div className="grid grid-cols-8 gap-0.5">
                  {searchResults.map((entry) => {
                    const active = activeEmojis.has(entry.emoji);
                    return (
                      <button
                        key={entry.emoji}
                        type="button"
                        title={entry.keywords[0]}
                        aria-label={`React with ${entry.emoji}`}
                        aria-pressed={active}
                        className={cn(
                          "flex size-7 items-center justify-center rounded-md text-base leading-none transition-colors",
                          active ? "bg-brand/18 ring-brand/40 ring-1" : "hover:bg-accent",
                        )}
                        onClick={() => pick(entry.emoji)}
                      >
                        {entry.emoji}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="text-muted-foreground py-4 text-center text-xs">No matching emoji</p>
              )
            ) : (
              <>
                {recentEmojis.length > 0 && (
                  <div>
                    <p className="text-muted-foreground mb-1 text-[10px] font-medium uppercase">
                      Recent
                    </p>
                    <div className="grid grid-cols-8 gap-0.5">
                      {recentEmojis.slice(0, 16).map((emoji) => {
                        const active = activeEmojis.has(emoji);
                        return (
                          <button
                            key={`recent:${emoji}`}
                            type="button"
                            aria-label={`React with ${emoji}`}
                            aria-pressed={active}
                            className={cn(
                              "flex size-7 items-center justify-center rounded-md text-base leading-none transition-colors",
                              active ? "bg-brand/18 ring-brand/40 ring-1" : "hover:bg-accent",
                            )}
                            onClick={() => pick(emoji)}
                          >
                            {emoji}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
                {EMOJI_CATEGORIES.map((category) => (
                  <div key={category.id}>
                    <p className="text-muted-foreground mb-1 text-[10px] font-medium uppercase">
                      {category.label}
                    </p>
                    <div className="grid grid-cols-8 gap-0.5">
                      {EMOJI_CATALOG.filter((entry) => entry.category === category.id).map(
                        (entry) => {
                          const active = activeEmojis.has(entry.emoji);
                          return (
                            <button
                              key={`${category.id}:${entry.emoji}`}
                              type="button"
                              title={entry.name}
                              aria-label={`React with ${entry.emoji}`}
                              aria-pressed={active}
                              className={cn(
                                "flex size-7 items-center justify-center rounded-md text-base leading-none transition-colors",
                                active ? "bg-brand/18 ring-brand/40 ring-1" : "hover:bg-accent",
                              )}
                              onClick={() => pick(entry.emoji)}
                            >
                              {entry.emoji}
                            </button>
                          );
                        },
                      )}
                    </div>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
