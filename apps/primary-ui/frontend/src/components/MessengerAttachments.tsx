import { useEffect, useState } from "react";
import {
  Download,
  ExternalLink,
  File,
  FileArchive,
  FileCode,
  FileSpreadsheet,
  FileText,
  Film,
  Music,
} from "lucide-react";

import { attachmentUrl, type AgentAttachment } from "../lib/app-chat";
import { areGifsEnabledFor, useGifPreferences } from "../lib/gif-preferences";
import { ChatGifPlayer } from "./ChatGifPlayer";

const RENDERABLE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

function normalizeMime(mediaType?: string): string {
  return (mediaType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
}

export function isRenderableAttachmentImage(mediaType?: string): boolean {
  return RENDERABLE_IMAGE_MIMES.has(normalizeMime(mediaType));
}

export function formatAttachmentBytes(size?: number): string {
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) return "";
  if (size < 1024) return `${Math.round(size)} B`;
  const kb = size / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

export function attachmentExtensionLabel(name?: string, mediaType?: string): string {
  const trimmed = (name ?? "").trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot > 0 && dot < trimmed.length - 1) {
    const ext = trimmed
      .slice(dot + 1)
      .replace(/[^a-zA-Z0-9]/g, "")
      .toUpperCase();
    if (ext && ext.length <= 8) return ext;
  }
  const mime = normalizeMime(mediaType);
  if (mime === "application/pdf") return "PDF";
  if (mime === "text/plain") return "TXT";
  if (mime === "application/json") return "JSON";
  if (mime === "text/csv") return "CSV";
  if (mime.startsWith("audio/")) return "AUDIO";
  if (mime.startsWith("video/")) return "VIDEO";
  return "FILE";
}

function FileTypeIcon({ name, mediaType }: { name?: string; mediaType?: string }) {
  const ext = attachmentExtensionLabel(name, mediaType).toLowerCase();
  const mime = normalizeMime(mediaType);
  const cls = "size-4 shrink-0";

  if (mime.startsWith("audio/") || ["mp3", "wav", "ogg", "m4a", "flac", "aac"].includes(ext)) {
    return <Music aria-hidden="true" className={cls} />;
  }
  if (mime.startsWith("video/") || ["mp4", "mov", "webm", "mkv", "avi"].includes(ext)) {
    return <Film aria-hidden="true" className={cls} />;
  }
  if (["zip", "tar", "gz", "tgz", "7z", "rar", "bz2", "xz"].includes(ext)) {
    return <FileArchive aria-hidden="true" className={cls} />;
  }
  if (["csv", "tsv", "xls", "xlsx", "ods", "numbers"].includes(ext) || mime.includes("sheet")) {
    return <FileSpreadsheet aria-hidden="true" className={cls} />;
  }
  if (
    [
      "ts",
      "tsx",
      "js",
      "jsx",
      "rs",
      "py",
      "go",
      "java",
      "c",
      "cpp",
      "h",
      "json",
      "yaml",
      "yml",
      "toml",
      "xml",
      "html",
      "css",
      "sh",
      "sql",
    ].includes(ext)
  ) {
    return <FileCode aria-hidden="true" className={cls} />;
  }
  if (
    mime === "application/pdf" ||
    mime.startsWith("text/") ||
    ["pdf", "txt", "md", "doc", "docx", "rtf", "log"].includes(ext)
  ) {
    return <FileText aria-hidden="true" className={cls} />;
  }
  return <File aria-hidden="true" className={cls} />;
}

function MessengerImageAttachment({
  attachment,
  href,
}: {
  attachment: AgentAttachment;
  href: string;
}) {
  const [failedHref, setFailedHref] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const label = attachment.name || "Attached image";

  useEffect(() => {
    setFailedHref(null);
    setRetryCount(0);
  }, [href]);

  if (failedHref === href) {
    return (
      <div
        data-slot="messenger-attachment-error"
        className="border-border/70 bg-muted/40 text-muted-foreground inline-flex flex-wrap items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs"
      >
        <span className="truncate">{label}</span>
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
          download={attachment.name || undefined}
          target="_blank"
          rel="noreferrer"
          className="text-foreground underline underline-offset-2"
        >
          Download
        </a>
      </div>
    );
  }

  return (
    <div
      data-slot="messenger-image-attachment"
      className="group/img relative inline-block max-w-full overflow-hidden rounded-xl border border-border/50 bg-muted/20"
    >
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="focus-visible:ring-ring block outline-none focus-visible:ring-2"
      >
        <img
          key={`${href}#${retryCount}`}
          src={href}
          alt={label}
          loading="lazy"
          className="block max-h-72 max-w-full object-contain"
          onError={() => setFailedHref(href)}
        />
      </a>
      <a
        href={href}
        download={attachment.name || undefined}
        title={`Download ${label}`}
        aria-label={`Download ${label}`}
        className="bg-background/90 text-foreground border-border/70 hover:bg-background focus-visible:ring-ring absolute top-2 right-2 inline-flex size-7 items-center justify-center rounded-md border opacity-0 shadow-sm backdrop-blur-sm transition-opacity outline-none focus-visible:opacity-100 focus-visible:ring-2 group-hover/img:opacity-100 pointer-coarse:opacity-100"
      >
        <Download aria-hidden="true" className="size-3.5" />
      </a>
    </div>
  );
}

function MessengerFileCard({ attachment, href }: { attachment: AgentAttachment; href: string }) {
  const name = attachment.name || "Attached file";
  const sizeLabel = formatAttachmentBytes(attachment.size);
  const extLabel = attachmentExtensionLabel(attachment.name, attachment.media_type);
  const mime = normalizeMime(attachment.media_type);
  const canOpenInline = mime === "application/pdf" || mime === "text/plain";

  return (
    <div
      data-slot="messenger-file-attachment"
      className="border-border/70 bg-muted/35 hover:bg-muted/55 flex max-w-sm items-center gap-2.5 rounded-xl border px-3 py-2 transition-colors"
    >
      <span className="bg-primary/10 text-primary flex size-9 shrink-0 items-center justify-center rounded-lg">
        <FileTypeIcon name={attachment.name} mediaType={attachment.media_type} />
      </span>
      <div className="min-w-0 flex-1">
        <a
          href={href}
          download={canOpenInline ? undefined : name}
          target="_blank"
          rel="noreferrer"
          title={name}
          className="text-foreground hover:underline block truncate text-xs font-medium"
        >
          {name}
        </a>
        <p className="text-muted-foreground mt-0.5 flex items-center gap-1.5 text-[11px]">
          <span className="font-mono text-[10px] font-medium uppercase">{extLabel}</span>
          {sizeLabel && (
            <>
              <span aria-hidden="true">·</span>
              <span>{sizeLabel}</span>
            </>
          )}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {canOpenInline && (
          <a
            href={href}
            target="_blank"
            rel="noreferrer"
            title={`Open ${name}`}
            aria-label={`Open ${name}`}
            className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring inline-flex size-7 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2"
          >
            <ExternalLink aria-hidden="true" className="size-3.5" />
          </a>
        )}
        <a
          href={href}
          download={name}
          title={`Download ${name}`}
          aria-label={`Download ${name}`}
          className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring inline-flex size-7 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2"
        >
          <Download aria-hidden="true" className="size-3.5" />
        </a>
      </div>
    </div>
  );
}

export function MessengerAttachments({
  attachments,
  source,
}: {
  attachments?: readonly AgentAttachment[];
  source?: string;
}) {
  const [gifPrefs] = useGifPreferences();
  const gifsEnabled = areGifsEnabledFor(gifPrefs, "messenger");

  if (!attachments || attachments.length === 0) return null;

  const isGifAttachment = (item: AgentAttachment) => normalizeMime(item.media_type) === "image/gif";
  const images = attachments.filter(
    (item) =>
      isRenderableAttachmentImage(item.media_type) && (!isGifAttachment(item) || gifsEnabled),
  );
  const files = attachments.filter(
    (item) =>
      !isRenderableAttachmentImage(item.media_type) || (isGifAttachment(item) && !gifsEnabled),
  );

  return (
    <div data-slot="messenger-attachments" className="mt-1.5 space-y-2">
      {images.length > 0 && (
        <div className="flex flex-wrap items-start gap-2">
          {images.map((image) =>
            isGifAttachment(image) && gifPrefs.styleAttachments ? (
              <ChatGifPlayer
                key={image.id}
                url={attachmentUrl(image.id, source)}
                title={image.name}
                downloadName={image.name || "animation.gif"}
                surface="messenger"
              />
            ) : (
              <MessengerImageAttachment
                key={image.id}
                attachment={image}
                href={attachmentUrl(image.id, source)}
              />
            ),
          )}
        </div>
      )}
      {files.length > 0 && (
        <ul aria-label="Attached files" className="flex flex-col gap-1.5">
          {files.map((file) => (
            <li key={file.id}>
              <MessengerFileCard attachment={file} href={attachmentUrl(file.id, source)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
