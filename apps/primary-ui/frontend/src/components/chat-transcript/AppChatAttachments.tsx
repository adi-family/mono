import { attachmentUrl, type AgentTurn } from "../../lib/app-chat";

export function AppChatAttachments({ turn, source }: { turn: AgentTurn; source?: string }) {
  if (!turn.images.length) return null;
  return (
    <ul aria-label="Attachments" className="text-muted-foreground mt-2 space-y-1 text-xs">
      {turn.images.map((image) => (
        <li key={image.id} className="wrap-anywhere">
          <a
            href={attachmentUrl(image.id, source)}
            target="_blank"
            rel="noreferrer"
            className="focus-visible:ring-ring inline-block rounded-md outline-none focus-visible:ring-2"
          >
            {["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.media_type) ? (
              <img
                src={attachmentUrl(image.id, source)}
                alt={image.name || "Attached image"}
                loading="lazy"
                className="max-h-48 max-w-full rounded-md object-contain"
              />
            ) : (
              image.name || "Attached file"
            )}
          </a>
        </li>
      ))}
    </ul>
  );
}
