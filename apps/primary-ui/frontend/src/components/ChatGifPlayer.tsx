import { memo, useCallback, useEffect, useState } from "react";
import { Download, ExternalLink, ImageOff, Pause, Play, Star } from "lucide-react";

import { cn } from "@design-system/ui";

import {
  areGifsEnabledFor,
  gifMaxHeightPx,
  gifRadiusClass,
  isFavoriteGif,
  toggleFavoriteGifInPrefs,
  useGifPreferences,
} from "../lib/gif-preferences";

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);

  return reduced;
}

export interface ChatGifPlayerProps {
  /** Resolved image URL ready for `<img src>`. */
  url: string;
  /** Original unrewritten URL used for saving favorites consistently. */
  rawUrl?: string;
  /** Optional caption/title for the GIF. */
  title?: string;
  /** Optional static preview image URL (used when paused). */
  stillUrl?: string;
  /** Chat surface used to evaluate the `scope` preference (`messenger` or `agent`). */
  surface?: "messenger" | "agent";
  /** Optional download filename (e.g. for uploaded `.gif` attachments). */
  downloadName?: string;
  /** Render slightly tighter vertical margins when inline inside prose. */
  standalone?: boolean;
  className?: string;
}

export const ChatGifPlayer = memo(function ChatGifPlayer({
  url,
  rawUrl,
  title,
  stillUrl,
  surface = "agent",
  downloadName,
  standalone = false,
  className,
}: ChatGifPlayerProps) {
  const [prefs, setPrefs] = useGifPreferences();
  const prefersReducedMotion = usePrefersReducedMotion();
  const enabled = areGifsEnabledFor(prefs, surface);

  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [manualPlaying, setManualPlaying] = useState<boolean | null>(null);
  const [capturedPoster, setCapturedPoster] = useState<string | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    setManualPlaying(null);
    setCapturedPoster(null);
    setFailedUrl(null);
    setRetryCount(0);
  }, [url]);

  // Reset manual override whenever the global autoplay mode changes in Preferences.
  useEffect(() => {
    setManualPlaying(null);
  }, [prefs.autoplay]);

  const effectiveUrl = rawUrl ?? url;
  const favorited = isFavoriteGif(prefs, effectiveUrl);
  const cleanTitle = (title ?? "").trim();
  const maxHeight = gifMaxHeightPx(prefs);
  const radiusClass = gifRadiusClass(prefs.radius);

  const defaultPlaying =
    prefs.autoplay === "always"
      ? true
      : prefs.autoplay === "system"
        ? !prefersReducedMotion
        : prefs.autoplay === "hover"
          ? hovered || focused
          : false;

  const isPlaying = manualPlaying ?? defaultPlaying;
  const pausedPosterSrc = stillUrl || capturedPoster;

  const captureFirstFrame = useCallback((img: HTMLImageElement) => {
    try {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (!w || !h) return;
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, w, h);
      const dataUrl = canvas.toDataURL("image/png");
      if (dataUrl.startsWith("data:image/")) {
        setCapturedPoster(dataUrl);
      }
    } catch {
      // Cross-origin GIFs without CORS headers cannot be read into a canvas; that's expected.
    }
  }, []);

  if (!enabled) {
    return (
      <span
        data-slot="chat-gif-disabled"
        className={cn(
          "border-border/70 bg-muted/35 text-muted-foreground inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs",
          standalone ? "my-1" : "my-0.5 align-middle",
          className,
        )}
      >
        <ImageOff aria-hidden="true" strokeWidth={1.5} className="size-3.5 shrink-0" />
        <span className="truncate">
          {cleanTitle ? `GIF: ${cleanTitle}` : "GIF hidden (disabled in Preferences)"}
        </span>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-foreground shrink-0 underline underline-offset-2"
        >
          Open
        </a>
      </span>
    );
  }

  if (failedUrl === url) {
    return (
      <span
        data-slot="chat-gif-error"
        className={cn(
          "border-border/70 bg-muted/40 text-muted-foreground inline-flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs",
          standalone ? "my-1" : "my-0.5",
          className,
        )}
      >
        <span>{cleanTitle ? `Could not load GIF “${cleanTitle}”` : "Could not load GIF"}</span>
        <button
          type="button"
          className="text-foreground underline underline-offset-2"
          onClick={() => {
            setFailedUrl(null);
            setRetryCount((n) => n + 1);
          }}
        >
          Retry
        </button>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="text-foreground underline underline-offset-2"
        >
          Open
        </a>
      </span>
    );
  }

  const togglePlay = () => setManualPlaying((current) => !(current ?? defaultPlaying));

  const toggleFavorite = () => {
    setPrefs((current) =>
      toggleFavoriteGifInPrefs(current, {
        id: `fav:${effectiveUrl}`,
        title: cleanTitle || "GIF",
        url: effectiveUrl,
        ...(stillUrl ? { stillUrl } : {}),
      }),
    );
  };

  return (
    <span
      role="group"
      aria-label={cleanTitle ? `GIF: ${cleanTitle}` : "GIF"}
      data-slot="chat-gif-player"
      data-playing={isPlaying ? "true" : "false"}
      data-autoplay={prefs.autoplay}
      className={cn(
        "group/gif relative inline-flex max-w-full flex-col align-top",
        standalone ? "my-1" : "my-1.5",
        className,
      )}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocused(false);
        }
      }}
    >
      <span
        className={cn(
          "border-border/60 bg-muted/30 relative inline-flex max-w-full overflow-hidden border",
          radiusClass,
        )}
      >
        {isPlaying ? (
          <button
            type="button"
            aria-label={cleanTitle ? `Pause GIF: ${cleanTitle}` : "Pause GIF"}
            className="focus-visible:ring-ring block cursor-pointer text-left outline-none focus-visible:ring-2"
            onClick={togglePlay}
          >
            <img
              key={`${url}#${retryCount}`}
              src={url}
              alt={cleanTitle || "GIF"}
              loading="lazy"
              decoding="async"
              draggable={false}
              style={{ maxHeight: `${maxHeight}px` }}
              className="block w-auto max-w-full object-contain"
              onLoad={(event) => {
                if (!stillUrl && !capturedPoster) {
                  captureFirstFrame(event.currentTarget);
                }
              }}
              onError={() => setFailedUrl(url)}
            />
          </button>
        ) : pausedPosterSrc ? (
          <button
            type="button"
            aria-label={cleanTitle ? `Play GIF: ${cleanTitle}` : "Play GIF"}
            className="focus-visible:ring-ring relative block cursor-pointer text-left outline-none focus-visible:ring-2"
            onClick={togglePlay}
          >
            <img
              src={pausedPosterSrc}
              alt={cleanTitle ? `${cleanTitle} (paused GIF)` : "Paused GIF"}
              draggable={false}
              style={{ maxHeight: `${maxHeight}px` }}
              className="block w-auto max-w-full object-contain brightness-90"
            />
            <span
              aria-hidden="true"
              className="bg-background/85 text-foreground border-border/80 absolute top-1/2 left-1/2 inline-flex -translate-x-1/2 -translate-y-1/2 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium backdrop-blur-sm"
            >
              <Play strokeWidth={1.5} className="size-3.5 fill-current" />
              <span>GIF</span>
            </span>
          </button>
        ) : (
          <button
            type="button"
            data-slot="chat-gif-paused-placeholder"
            aria-label={cleanTitle ? `Play GIF: ${cleanTitle}` : "Play GIF"}
            style={{ minHeight: `${Math.min(120, maxHeight)}px` }}
            className="hover:bg-muted/60 focus-visible:ring-ring flex w-60 max-w-full cursor-pointer flex-col items-center justify-center gap-2 px-4 py-5 text-center transition-colors outline-none focus-visible:ring-2"
            onClick={togglePlay}
          >
            <span className="bg-background/90 text-foreground border-border/80 inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium">
              <Play strokeWidth={1.5} aria-hidden="true" className="size-3.5 fill-current" />
              <span>Play GIF</span>
            </span>
            {cleanTitle && (
              <span className="text-muted-foreground line-clamp-1 max-w-full text-xs">
                {cleanTitle}
              </span>
            )}
          </button>
        )}

        {/* Quiet corner GIF badge */}
        {prefs.showBadge && isPlaying && (
          <span
            aria-hidden="true"
            data-slot="chat-gif-badge"
            className="bg-background/80 text-foreground border-border/60 pointer-events-none absolute bottom-2 left-2 rounded px-1.5 py-0.5 font-mono text-[10px] leading-none font-medium backdrop-blur-sm"
          >
            GIF
          </span>
        )}

        {/* Hover/focus action bar */}
        <span
          data-slot="chat-gif-actions"
          className="absolute top-2 right-2 flex items-center gap-1 opacity-0 transition-opacity group-focus-within/gif:opacity-100 group-hover/gif:opacity-100 pointer-coarse:opacity-100"
        >
          <button
            type="button"
            aria-label={isPlaying ? "Pause GIF" : "Play GIF"}
            title={isPlaying ? "Pause" : "Play"}
            className="bg-background/85 text-foreground border-border/70 hover:bg-background focus-visible:ring-ring inline-flex size-6.5 cursor-pointer items-center justify-center rounded-md border backdrop-blur-sm outline-none focus-visible:ring-2"
            onClick={togglePlay}
          >
            {isPlaying ? (
              <Pause aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            ) : (
              <Play aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            )}
          </button>
          <button
            type="button"
            aria-label={favorited ? "Remove GIF from favorites" : "Save GIF to favorites"}
            title={favorited ? "Remove from favorites" : "Favorite GIF"}
            aria-pressed={favorited}
            className={cn(
              "bg-background/85 border-border/70 hover:bg-background focus-visible:ring-ring inline-flex size-6.5 cursor-pointer items-center justify-center rounded-md border backdrop-blur-sm outline-none focus-visible:ring-2",
              favorited ? "text-amber-500" : "text-foreground",
            )}
            onClick={toggleFavorite}
          >
            <Star
              aria-hidden="true"
              strokeWidth={1.5}
              className={cn("size-3.5", favorited && "fill-current")}
            />
          </button>
          {downloadName && (
            <a
              href={url}
              download={downloadName}
              aria-label={`Download ${downloadName}`}
              title={`Download ${downloadName}`}
              className="bg-background/85 text-foreground border-border/70 hover:bg-background focus-visible:ring-ring inline-flex size-6.5 items-center justify-center rounded-md border backdrop-blur-sm outline-none focus-visible:ring-2"
            >
              <Download aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
            </a>
          )}
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open GIF in new tab"
            title="Open original"
            className="bg-background/85 text-foreground border-border/70 hover:bg-background focus-visible:ring-ring inline-flex size-6.5 items-center justify-center rounded-md border backdrop-blur-sm outline-none focus-visible:ring-2"
          >
            <ExternalLink aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
          </a>
        </span>
      </span>

      {cleanTitle && prefs.showCaption !== "never" && (
        <span
          data-slot="chat-gif-caption"
          className={cn(
            "text-muted-foreground mt-1 max-w-full truncate px-0.5 text-[11px] leading-4",
            prefs.showCaption === "hover" &&
              "opacity-0 transition-opacity group-focus-within/gif:opacity-100 group-hover/gif:opacity-100 pointer-coarse:opacity-100",
          )}
        >
          {cleanTitle}
        </span>
      )}
    </span>
  );
});
