import {
  ArrowUpRight,
  Headphones,
  HeadphoneOff,
  Mic,
  MicOff,
  MonitorOff,
  PhoneOff,
  RefreshCw,
  Volume2,
} from "lucide-react";
import { useLocation, useNavigate } from "react-router-dom";

import { Button } from "@design-system/ui";

import { useCall } from "../../lib/call-context";
import { callSourceFromHref, normalizeCallSource } from "../../lib/call-protocol";

function splitPathname(href: string): string {
  const qIndex = href.indexOf("?");
  const hashIndex = href.indexOf("#");
  const cut = qIndex === -1 ? hashIndex : hashIndex === -1 ? qIndex : Math.min(qIndex, hashIndex);
  return cut === -1 ? href : href.slice(0, cut);
}

/**
 * Compact floating bar shown when the user is in an active call but navigated to another page or chat.
 */
export function FloatingCallBar() {
  const {
    activeCall,
    toggleMute,
    toggleDeafen,
    toggleScreen,
    reconnectCall,
    unlockAudio,
    leaveCall,
  } = useCall();
  const { pathname, search } = useLocation();
  const navigate = useNavigate();

  if (!activeCall) return null;

  // Hide only when viewing the exact call room route (matching both pathname and ?node= source).
  const targetPath = splitPathname(activeCall.href);
  const targetSource = normalizeCallSource(
    activeCall.source ?? callSourceFromHref(activeCall.href),
  );
  const currentSource = normalizeCallSource(new URLSearchParams(search).get("node"));
  if (pathname === targetPath && currentSource === targetSource) {
    return null;
  }

  const snap = activeCall.snapshot;
  const count = 1 + snap.participants.length;

  return (
    <div
      data-slot="floating-call-bar"
      role="region"
      aria-label="Active call controls"
      className="bg-popover/95 text-popover-foreground border-border fixed right-4 bottom-4 z-50 flex items-center gap-1.5 rounded-full border py-1.5 pr-2 pl-3 shadow-xl backdrop-blur-md"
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

      {snap.audioLocked && (
        <Button
          type="button"
          size="sm"
          className="h-7 gap-1 rounded-full bg-amber-500 px-2.5 text-[11px] text-white hover:bg-amber-600"
          title="Enable call audio"
          onClick={() => void unlockAudio()}
        >
          <Volume2 aria-hidden="true" className="size-3" />
          <span>Audio</span>
        </Button>
      )}

      {snap.status === "error" && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1 rounded-full px-2 text-[11px]"
          title="Reconnect call"
          onClick={reconnectCall}
        >
          <RefreshCw aria-hidden="true" className="size-3" />
          <span>Reconnect</span>
        </Button>
      )}

      {snap.screen && (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="h-7 gap-1 rounded-full bg-emerald-500/15 px-2 text-[11px] font-medium text-emerald-700 hover:bg-destructive/15 hover:text-destructive dark:text-emerald-300"
          title="You are sharing your screen — click to stop"
          aria-label="Stop sharing screen"
          onClick={() => void toggleScreen()}
        >
          <MonitorOff aria-hidden="true" className="size-3" />
          <span className="hidden sm:inline">Stop share</span>
        </Button>
      )}

      <Button
        type="button"
        size="icon"
        variant={snap.muted ? "destructive" : "ghost"}
        className="size-7 rounded-full"
        aria-label={snap.muted ? "Unmute" : "Mute"}
        title={snap.muted ? "Unmute" : "Mute"}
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
        variant={snap.deafened ? "destructive" : "ghost"}
        className="size-7 rounded-full"
        aria-label={snap.deafened ? "Undeafen" : "Deafen"}
        title={snap.deafened ? "Undeafen audio" : "Deafen incoming audio"}
        onClick={toggleDeafen}
      >
        {snap.deafened ? (
          <HeadphoneOff aria-hidden="true" className="size-3.5" />
        ) : (
          <Headphones aria-hidden="true" className="size-3.5" />
        )}
      </Button>

      <Button
        type="button"
        size="icon"
        variant="destructive"
        className="size-7 rounded-full"
        aria-label="Leave call"
        title="Leave call"
        onClick={leaveCall}
      >
        <PhoneOff aria-hidden="true" className="size-3.5" />
      </Button>
    </div>
  );
}
