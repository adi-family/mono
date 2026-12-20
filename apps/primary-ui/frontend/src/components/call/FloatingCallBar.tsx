import { ArrowUpRight, Mic, MicOff, PhoneOff } from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";

import { Button } from "@design-system/ui";

import { useCall } from "../../lib/call-context";

/**
 * Compact floating bar shown when the user is in an active call but navigated to another page or chat.
 */
export function FloatingCallBar() {
  const { activeCall, toggleMute, leaveCall } = useCall();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();

  if (!activeCall) return null;
  const currentUrl = `${pathname}${search}`;
  if (currentUrl === activeCall.href || pathname === activeCall.href) return null;

  const snap = activeCall.snapshot;
  const count = 1 + snap.participants.length;

  return (
    <div
      data-slot="floating-call-bar"
      role="region"
      aria-label="Active call controls"
      className="bg-popover/95 text-popover-foreground border-border fixed right-4 bottom-4 z-50 flex items-center gap-2 rounded-full border py-1.5 pr-2 pl-3 shadow-xl backdrop-blur-md"
    >
      <span
        className={`size-2 shrink-0 animate-pulse rounded-full ${
          snap.status === "connected"
            ? "bg-emerald-500"
            : snap.status === "error"
              ? "bg-destructive"
              : "bg-amber-500"
        }`}
      />
      <button
        type="button"
        className="flex max-w-44 items-center gap-1 text-left text-xs font-medium hover:underline"
        title="Return to call"
        onClick={() => navigate(activeCall.href)}
      >
        <span className="truncate">{activeCall.title}</span>
        <span className="text-muted-foreground shrink-0 tabular-nums">· {count}</span>
        <ArrowUpRight aria-hidden="true" className="size-3 shrink-0 opacity-75" />
      </button>
      <Button
        type="button"
        size="icon"
        variant={snap.muted ? "destructive" : "ghost"}
        className="size-7 rounded-full"
        aria-label={snap.muted ? "Unmute" : "Mute"}
        onClick={toggleMute}
      >
        {snap.muted ? (
          <MicOff aria-hidden="true" className="size-3.5" />
        ) : (
          <Mic aria-hidden="true" className="size-3.5" />
        )}
      </Button>
      <Button
        type="button"
        size="icon"
        variant="destructive"
        className="size-7 rounded-full"
        aria-label="Leave call"
        onClick={leaveCall}
      >
        <PhoneOff aria-hidden="true" className="size-3.5" />
      </Button>
    </div>
  );
}
