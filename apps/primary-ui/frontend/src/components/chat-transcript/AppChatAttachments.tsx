import { useEffect, useState } from "react";

import { attachmentUrl, type AgentTurn } from "../../lib/app-chat";
import { areGifsEnabledFor, useGifPreferences } from "../../lib/gif-preferences";
import { ChatGifPlayer } from "../ChatGifPlayer";

const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

function isRenderableImageMime(mediaType?: string): boolean {
  if (!mediaType) return false;
  const base = mediaType.split(";")[0]?.trim().toLowerCase() ?? "";
  return IMAGE_MIME_TYPES.has(base);
}

function AttachmentImage({ href, name }: { href: string; name: string }) {
  const [failedHref, setFailedHref] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);

  useEffect(() => {
    setFailedHref(null);
    setRetryCount(0);
  }, [href]);

  if (failedHref === href) {
    return (
      <div
        data-slot="chat-attachment-error"
        className="border-border/70 bg-muted/40 text-muted-foreground inline-flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs"
      >
        <span>{name || "Attached image"}</span>
        <button
          type="button"
          className="text-foreground underline underline-offset-2"
          onClick={() => {
            setFailedHref(null);
            setRetryCount((n) => n + 1);
          }}
        >
          Retry
        </button>
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          className="text-foreground underline underline-offset-2"
        >
          Open
        </a>
      </div>
    );
  }

  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="focus-visible:ring-ring inline-block rounded-md outline-none focus-visible:ring-2"
    >
      <img
        key={`${href}#${retryCount}`}
        src={href}
        alt={name || "Attached image"}
        loading="lazy"
        className="max-h-48 max-w-full rounded-md object-contain"
        onError={() => setFailedHref(href)}
      />
    </a>
  );
}

export function AppChatAttachments({ turn, source }: { turn: AgentTurn; source?: string }) {
  const [gifPrefs] = useGifPreferences();
  const gifsEnabled = areGifsEnabledFor(gifPrefs, "agent");

  if (!turn.images.length) return null;
  return (
    <ul aria-label="Attachments" className="text-muted-foreground mt-2 space-y-1 text-xs">
      {turn.images.map((image) => {
        const href = attachmentUrl(image.id, source);
        const isGif = (image.media_type ?? "").split(";")[0]?.trim().toLowerCase() === "image/gif";
        return (
          <li key={image.id} className="wrap-anywhere">
            {isGif ? (
              !gifsEnabled ? (
                <a
                  href={href}
                  target="_blank"
                  rel="noreferrer"
                  data-slot="chat-gif-attachment-disabled"
                  className="focus-visible:ring-ring inline-block rounded-md underline underline-offset-2 outline-none focus-visible:ring-2"
                >
                  {image.name || "Attached GIF"}
                </a>
              ) : gifPrefs.styleAttachments ? (
                <ChatGifPlayer
                  url={href}
                  title={image.name || "Attached GIF"}
                  downloadName={image.name || "animation.gif"}
                  surface="agent"
                />
              ) : (
                <AttachmentImage href={href} name={image.name || "Attached GIF"} />
              )
            ) : isRenderableImageMime(image.media_type) ? (
              <AttachmentImage href={href} name={image.name || "Attached image"} />
            ) : (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className="focus-visible:ring-ring inline-block rounded-md outline-none focus-visible:ring-2"
              >
                {image.name || "Attached file"}
              </a>
            )}
          </li>
        );
      })}
    </ul>
  );
}
