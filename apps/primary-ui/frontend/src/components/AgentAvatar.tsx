import { memo, useEffect, useState } from "react";
import { Bot } from "lucide-react";
import { cn } from "@design-system/ui";
import { resolveAgentAvatarUrl } from "../lib/agent-avatars";

type AvatarSize = "2xs" | "xs" | "sm" | "md" | "lg" | "xl";

const SIZE_CLASSES: Record<AvatarSize, { box: string; icon: string }> = {
  "2xs": { box: "size-4", icon: "size-2.5" },
  xs: { box: "size-8", icon: "size-4" },
  sm: { box: "size-9", icon: "size-4.5" },
  md: { box: "size-10", icon: "size-5" },
  lg: { box: "size-14", icon: "size-7" },
  xl: { box: "size-20", icon: "size-10" },
};

export const AgentAvatar = memo(function AgentAvatar({
  avatar,
  source,
  size = "xs",
  className,
  "data-slot": dataSlot = "app-agent-avatar",
}: {
  avatar?: string | null;
  source?: string;
  size?: AvatarSize;
  className?: string;
  "data-slot"?: string;
}) {
  const url = resolveAgentAvatarUrl(avatar, source);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  useEffect(() => {
    setFailedUrl(null);
  }, [url]);

  const showImage = Boolean(url) && failedUrl !== url;
  const dims = SIZE_CLASSES[size];

  return (
    <span
      data-slot={dataSlot}
      aria-hidden="true"
      className={cn(
        "border-border/70 flex shrink-0 items-center justify-center overflow-hidden rounded-full border",
        showImage ? "bg-white" : "bg-foreground/8 text-sky-500 dark:text-sky-400",
        dims.box,
        className,
      )}
    >
      {showImage ? (
        <img
          src={url!}
          alt=""
          loading="lazy"
          decoding="async"
          className="size-full object-cover"
          onError={() => setFailedUrl(url)}
        />
      ) : (
        <Bot className={dims.icon} />
      )}
    </span>
  );
});
