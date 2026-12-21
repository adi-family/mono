import { Phone, PhoneCall, PhoneOff } from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { useCall } from "../../lib/call-context";
import { callSourceFromHref, normalizeCallSource } from "../../lib/call-protocol";

export function CallButton({
  roomKey,
  source,
  title,
  href,
}: {
  roomKey: string;
  source?: string;
  title: string;
  href: string;
}) {
  const { activeCall, getActiveRoom, joinCall, leaveCall } = useCall();
  const resolvedSource = normalizeCallSource(source ?? callSourceFromHref(href));
  const isInThisCall = activeCall?.roomKey === roomKey && activeCall?.source === resolvedSource;
  const activeRoom = getActiveRoom(roomKey, resolvedSource);
  const peerCount = isInThisCall
    ? 1 + (activeCall?.snapshot.participants.length ?? 0)
    : (activeRoom?.participants.length ?? 0);

  if (isInThisCall) {
    return (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-8 gap-1.5 rounded-full bg-emerald-500/15 px-2.5 text-xs font-medium text-emerald-700 hover:bg-destructive/15 hover:text-destructive dark:text-emerald-300"
        title="Leave call"
        aria-label="Leave call"
        onClick={leaveCall}
      >
        <PhoneOff aria-hidden="true" className="size-3.5" />
        <span className="hidden sm:inline">In call</span>
        <span className="tabular-nums">{peerCount}</span>
      </Button>
    );
  }

  if (peerCount > 0) {
    return (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-8 gap-1.5 rounded-full bg-emerald-500/15 px-2.5 text-xs font-medium text-emerald-700 hover:bg-emerald-500/25 dark:text-emerald-300"
        title={`Join active call (${peerCount} connected)`}
        aria-label={`Join call (${peerCount} connected)`}
        onClick={() => void joinCall({ roomKey, source: resolvedSource, title, href })}
      >
        <PhoneCall aria-hidden="true" className="size-3.5 animate-pulse" />
        <span>Join</span>
        <span className="tabular-nums">{peerCount}</span>
      </Button>
    );
  }

  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className={cn("text-muted-foreground hover:text-foreground size-8 shrink-0")}
      title="Start voice / video call"
      aria-label="Start call"
      onClick={() => void joinCall({ roomKey, source: resolvedSource, title, href })}
    >
      <Phone aria-hidden="true" className="size-3.5" />
    </Button>
  );
}
