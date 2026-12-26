import { memo, useEffect, useState } from "react";

import { cn } from "@design-system/ui";

import { initialsOf, senderAccent, senderAccentKey } from "../lib/messenger-format";
import { resolveUserAvatarUrl } from "../lib/user-profiles";

type UserAvatarSize = "2xs" | "xs" | "sm" | "md" | "lg" | "xl" | "2xl";

const SIZE_CLASSES: Record<UserAvatarSize, { box: string; text: string; dot: string }> = {
  "2xs": { box: "size-6", text: "text-[10px]", dot: "size-1.5 ring-1" },
  xs: { box: "size-7", text: "text-[11px]", dot: "size-2 ring-2" },
  sm: { box: "size-8", text: "text-[11px]", dot: "size-2 ring-2" },
  md: { box: "size-9", text: "text-xs", dot: "size-2.5 ring-2" },
  lg: { box: "size-12", text: "text-sm", dot: "size-3 ring-2" },
  xl: { box: "size-16", text: "text-lg", dot: "size-3.5 ring-2" },
  "2xl": { box: "size-20", text: "text-xl", dot: "size-4 ring-2" },
};

export const UserAvatar = memo(function UserAvatar({
  id,
  label,
  avatar,
  source,
  senderSource,
  size = "md",
  online = false,
  className,
}: {
  id: string;
  label: string;
  avatar?: string | null;
  /** Server hosting the avatar image (`undefined` for this machine). */
  source?: string;
  /** Optional sender_source for deterministic color key parity with messages. */
  senderSource?: string;
  size?: UserAvatarSize;
  online?: boolean;
  className?: string;
}) {
  const url = resolveUserAvatarUrl(avatar, source);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  useEffect(() => {
    setFailedUrl(null);
  }, [url]);

  const showImage = Boolean(url) && failedUrl !== url;
  const dims = SIZE_CLASSES[size];
  const normalizedId = id.trim();
  const effectiveSenderSource =
    senderSource !== undefined
      ? senderSource
      : normalizedId && normalizedId.toLowerCase() !== "local"
        ? normalizedId
        : undefined;
  const accent = senderAccent(
    senderAccentKey({
      sender_kind: "user",
      sender_id: id,
      ...(effectiveSenderSource ? { sender_source: effectiveSenderSource } : {}),
    }),
  );

  return (
    <span
      data-slot="user-avatar"
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center",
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
          className="border-border/60 size-full rounded-full border object-cover select-none"
          onError={() => setFailedUrl(url)}
        />
      ) : (
        <span
          aria-hidden="true"
          className={cn(
            "flex size-full items-center justify-center rounded-full font-semibold select-none",
            accent.avatarBg,
            accent.text,
            dims.text,
          )}
        >
          {initialsOf(label || id)}
        </span>
      )}
      {online && (
        <span
          aria-label="Online"
          className={cn(
            "ring-background absolute right-0 bottom-0 rounded-full bg-emerald-500",
            dims.dot,
          )}
        />
      )}
    </span>
  );
});
