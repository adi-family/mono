import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronUp,
  Headphones,
  HeadphoneOff,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Monitor,
  MonitorOff,
  PhoneCall,
  PhoneOff,
  RefreshCw,
  Video,
  VideoOff,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { CALL_BUFFER_MODES, CALL_BUFFER_PRESETS, isCallBufferMode } from "../../lib/call-buffer";
import { useCall } from "../../lib/call-context";
import { MEDIA_KIND_SCREEN, MEDIA_KIND_VIDEO, type CallPeerInfo } from "../../lib/call-protocol";

function initialsOf(name: string): string {
  const words = name
    .trim()
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
  return name.trim().slice(0, 2).toUpperCase() || "U";
}

function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function LocalVideoPreview({
  stream,
  mirrored = false,
  className,
}: {
  stream: MediaStream | null;
  mirrored?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    if (stream) {
      void el.play().catch(() => {});
    }
    return () => {
      el.srcObject = null;
    };
  }, [stream]);

  return (
    <video
      ref={ref}
      muted
      playsInline
      autoPlay
      className={cn("h-full w-full object-cover", mirrored && "-scale-x-100", className)}
    />
  );
}

function RemoteVisualCanvas({
  senderSlot,
  kind,
  className,
}: {
  senderSlot: number;
  kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN;
  className?: string;
}) {
  const { subscribeVisualFrames } = useCall();
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    return subscribeVisualFrames((frame) => {
      if (frame.kind !== kind || frame.senderSlot !== senderSlot) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      if (canvas.width !== frame.bitmap.width || canvas.height !== frame.bitmap.height) {
        canvas.width = frame.bitmap.width;
        canvas.height = frame.bitmap.height;
      }
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(frame.bitmap, 0, 0);
    });
  }, [subscribeVisualFrames, senderSlot, kind]);

  return (
    <canvas
      ref={canvasRef}
      className={cn(
        "h-full w-full",
        kind === MEDIA_KIND_SCREEN ? "object-contain bg-black" : "object-cover",
        className,
      )}
    />
  );
}

function ParticipantTile({
  name,
  muted,
  speaking,
  video,
  screen,
  isSelf,
  slot,
  localVideoStream,
}: {
  name: string;
  muted: boolean;
  speaking: boolean;
  video: boolean;
  screen: boolean;
  isSelf: boolean;
  slot: number;
  localVideoStream?: MediaStream | null;
}) {
  return (
    <div
      data-slot="call-participant-tile"
      className={cn(
        "bg-muted/60 relative flex aspect-video min-h-[112px] items-center justify-center overflow-hidden rounded-xl border transition-all",
        speaking ? "border-emerald-500 ring-2 ring-emerald-500/40" : "border-border/70",
      )}
    >
      {video ? (
        isSelf ? (
          <LocalVideoPreview stream={localVideoStream ?? null} mirrored />
        ) : (
          <RemoteVisualCanvas senderSlot={slot} kind={MEDIA_KIND_VIDEO} />
        )
      ) : (
        <div
          className={cn(
            "flex size-12 items-center justify-center rounded-full text-sm font-semibold transition-transform",
            isSelf
              ? "bg-primary/20 text-primary"
              : "bg-emerald-500/18 text-emerald-700 dark:text-emerald-300",
            speaking && "scale-105 ring-2 ring-emerald-500/60",
          )}
        >
          {initialsOf(name)}
        </div>
      )}

      <div className="bg-background/75 text-foreground absolute right-2 bottom-2 left-2 flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] backdrop-blur-sm">
        <span className="min-w-0 flex-1 truncate font-medium">
          {name}
          {isSelf ? " (You)" : ""}
        </span>
        {screen && (
          <Monitor aria-label="Sharing screen" className="size-3 shrink-0 text-emerald-500" />
        )}
        {muted ? (
          <MicOff aria-label="Muted" className="text-destructive size-3 shrink-0" />
        ) : speaking ? (
          <Mic aria-label="Speaking" className="size-3 shrink-0 text-emerald-500" />
        ) : null}
      </div>
    </div>
  );
}

export function CallStage({
  roomKey,
  title,
  href,
}: {
  roomKey: string;
  title: string;
  href: string;
}) {
  const {
    activeCall,
    activeRoomsByKey,
    joinCall,
    leaveCall,
    reconnectCall,
    toggleMute,
    toggleDeafen,
    toggleVideo,
    toggleScreen,
    bufferMode,
    setBufferMode,
  } = useCall();

  const [collapsed, setCollapsed] = useState(false);
  const [expandedStage, setExpandedStage] = useState(false);
  const [now, setNow] = useState(Date.now);

  const isInThisCall = activeCall?.roomKey === roomKey;
  const remoteActiveRoom = activeRoomsByKey.get(roomKey);

  useEffect(() => {
    if (!isInThisCall) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isInThisCall]);

  const screenSharers = useMemo(() => {
    if (!isInThisCall || !activeCall)
      return [] as Array<{ isSelf: boolean; slot: number; name: string }>;
    const list: Array<{ isSelf: boolean; slot: number; name: string }> = [];
    if (activeCall.snapshot.screen) {
      list.push({
        isSelf: true,
        slot: activeCall.snapshot.self?.slot ?? 0,
        name: activeCall.snapshot.self?.name ?? "You",
      });
    }
    for (const peer of activeCall.snapshot.participants) {
      if (peer.screen) {
        list.push({ isSelf: false, slot: peer.slot, name: peer.name });
      }
    }
    return list;
  }, [isInThisCall, activeCall]);

  // If someone else is in a call in this room and we haven't joined yet, show a compact join banner.
  if (!isInThisCall) {
    if (!remoteActiveRoom || remoteActiveRoom.participants.length === 0) return null;
    const names = remoteActiveRoom.participants
      .slice(0, 3)
      .map((p) => p.name)
      .join(", ");
    const extra =
      remoteActiveRoom.participants.length > 3
        ? ` +${remoteActiveRoom.participants.length - 3}`
        : "";
    return (
      <div
        data-slot="call-join-banner"
        className="border-border/70 bg-emerald-500/10 flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2 text-xs"
      >
        <div className="flex min-w-0 items-center gap-2">
          <PhoneCall
            aria-hidden="true"
            className="size-3.5 shrink-0 animate-pulse text-emerald-600 dark:text-emerald-400"
          />
          <span className="truncate font-medium">
            Active call · {names}
            {extra}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            className="h-7 bg-emerald-600 px-3 text-xs text-white hover:bg-emerald-700"
            onClick={() => void joinCall({ roomKey, title, href })}
          >
            Join call
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-2.5 text-xs"
            onClick={() => void joinCall({ roomKey, title, href, withVideo: true })}
          >
            <Video aria-hidden="true" className="size-3" />
            <span>Join with video</span>
          </Button>
        </div>
      </div>
    );
  }

  const snap = activeCall.snapshot;
  const selfName = snap.self?.name ?? "You";
  const selfSlot = snap.self?.slot ?? 0;
  const totalCount = 1 + snap.participants.length;
  const duration = formatDuration(now - activeCall.startedAt);
  const primaryScreen = screenSharers[0];

  const allPeers: Array<{ isSelf: boolean; peer: CallPeerInfo }> = [
    {
      isSelf: true,
      peer: {
        slot: selfSlot,
        id: snap.self?.id ?? "local",
        name: selfName,
        muted: snap.muted,
        video: snap.video,
        screen: snap.screen,
        speaking: snap.speaking,
        joined_at: activeCall.startedAt,
      },
    },
    ...snap.participants.map((peer) => ({ isSelf: false, peer })),
  ];

  return (
    <section
      data-slot="call-stage"
      aria-label="Active call"
      className={cn(
        "border-border/80 bg-card/90 flex shrink-0 flex-col border-b backdrop-blur-sm",
        expandedStage && "fixed inset-3 z-50 rounded-2xl border shadow-2xl",
      )}
    >
      {/* Top call bar */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 sm:px-4">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span
            className={cn(
              "size-2 shrink-0 rounded-full",
              snap.status === "connected"
                ? "bg-emerald-500"
                : snap.status === "connecting" || snap.status === "reconnecting"
                  ? "animate-pulse bg-amber-500"
                  : "bg-destructive",
            )}
          />
          <span className="truncate font-semibold">
            {snap.status === "connected"
              ? "Call connected"
              : snap.status === "connecting"
                ? "Connecting call…"
                : snap.status === "reconnecting"
                  ? "Reconnecting call…"
                  : "Call interrupted"}
          </span>
          {snap.status === "error" && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 gap-1 rounded-full px-2 text-[11px]"
              onClick={reconnectCall}
            >
              <RefreshCw aria-hidden="true" className="size-2.5" />
              <span>Reconnect</span>
            </Button>
          )}
          <span className="text-muted-foreground tabular-nums">
            · {totalCount} {totalCount === 1 ? "person" : "people"} · {duration}
          </span>
          {snap.status === "connected" &&
            (snap.bufferStats.state !== "idle" || snap.participants.length > 0) && (
              <span
                data-slot="call-buffer-indicator"
                title={`Audio jitter buffer (${CALL_BUFFER_PRESETS[snap.bufferMode].label}): ${snap.bufferStats.bufferedMs}ms buffered / ${snap.bufferStats.targetMs}ms target · jitter ${snap.bufferStats.jitterMs}ms · underruns ${snap.bufferStats.underruns}`}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium tabular-nums",
                  snap.bufferStats.state === "buffering"
                    ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                    : "bg-muted text-muted-foreground",
                )}
              >
                <Activity
                  aria-hidden="true"
                  className={cn(
                    "size-2.5",
                    snap.bufferStats.state === "buffering" && "animate-pulse",
                  )}
                />
                {snap.bufferStats.state === "buffering"
                  ? `Buffering… ${snap.bufferStats.bufferedMs}/${snap.bufferStats.targetMs}ms`
                  : `${snap.bufferStats.bufferedMs || snap.bufferStats.targetMs}ms buf`}
              </span>
            )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label={expandedStage ? "Exit fullscreen" : "Expand call stage"}
            title={expandedStage ? "Exit fullscreen" : "Expand call stage"}
            onClick={() => {
              setExpandedStage((v) => !v);
              setCollapsed(false);
            }}
          >
            {expandedStage ? (
              <Minimize2 aria-hidden="true" className="size-3.5" />
            ) : (
              <Maximize2 aria-hidden="true" className="size-3.5" />
            )}
          </Button>
          {!expandedStage && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={collapsed ? "Show call stage" : "Collapse call stage"}
              title={collapsed ? "Show call stage" : "Collapse call stage"}
              onClick={() => setCollapsed((v) => !v)}
            >
              {collapsed ? (
                <ChevronDown aria-hidden="true" className="size-3.5" />
              ) : (
                <ChevronUp aria-hidden="true" className="size-3.5" />
              )}
            </Button>
          )}
        </div>
      </div>

      {/* Notices */}
      {(snap.error || snap.micNotice) && (
        <div className="px-4 pb-1.5 text-[11px]">
          {snap.error && (
            <p role="alert" className="text-destructive">
              {snap.error}
            </p>
          )}
          {snap.micNotice && <p className="text-muted-foreground">{snap.micNotice}</p>}
        </div>
      )}

      {/* Video & Screen Stage */}
      {!collapsed && (
        <div
          className={cn(
            "px-3 pb-2.5 sm:px-4",
            expandedStage ? "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto" : "space-y-2.5",
          )}
        >
          {primaryScreen && (
            <div
              className={cn(
                "border-border relative overflow-hidden rounded-xl border bg-black",
                expandedStage ? "min-h-[320px] flex-1" : "aspect-video max-h-[340px] w-full",
              )}
            >
              {primaryScreen.isSelf ? (
                <LocalVideoPreview
                  stream={snap.localScreenStream}
                  className="bg-black object-contain"
                />
              ) : (
                <RemoteVisualCanvas senderSlot={primaryScreen.slot} kind={MEDIA_KIND_SCREEN} />
              )}
              <div className="bg-background/80 text-foreground absolute top-2 left-2 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium backdrop-blur-sm">
                <Monitor aria-hidden="true" className="size-3 text-emerald-500" />
                <span>
                  {primaryScreen.isSelf
                    ? "You are sharing your screen"
                    : `${primaryScreen.name}’s screen`}
                </span>
              </div>
            </div>
          )}

          <div
            className={cn(
              "grid gap-2",
              allPeers.length === 1
                ? "grid-cols-1 max-w-xs"
                : allPeers.length === 2
                  ? "grid-cols-2 max-w-2xl"
                  : allPeers.length <= 4
                    ? "grid-cols-2 sm:grid-cols-4"
                    : "grid-cols-2 sm:grid-cols-3 md:grid-cols-4",
            )}
          >
            {allPeers.map(({ isSelf, peer }) => (
              <ParticipantTile
                key={isSelf ? "self" : `peer-${peer.slot}`}
                name={peer.name}
                muted={peer.muted}
                speaking={peer.speaking}
                video={peer.video}
                screen={peer.screen}
                isSelf={isSelf}
                slot={peer.slot}
                localVideoStream={isSelf ? snap.localVideoStream : undefined}
              />
            ))}
          </div>
        </div>
      )}

      {/* Controls bar */}
      <div className="border-border/60 flex flex-wrap items-center justify-center gap-2 border-t px-3 py-2">
        <Button
          type="button"
          size="sm"
          variant={snap.muted ? "destructive" : "secondary"}
          className="h-8 gap-1.5 rounded-full px-3 text-xs"
          onClick={toggleMute}
        >
          {snap.muted ? (
            <MicOff aria-hidden="true" className="size-3.5" />
          ) : (
            <Mic aria-hidden="true" className="size-3.5" />
          )}
          <span>{snap.muted ? "Unmute" : "Mute"}</span>
        </Button>

        <Button
          type="button"
          size="sm"
          variant={snap.video ? "default" : "secondary"}
          className="h-8 gap-1.5 rounded-full px-3 text-xs"
          onClick={() => void toggleVideo()}
        >
          {snap.video ? (
            <Video aria-hidden="true" className="size-3.5" />
          ) : (
            <VideoOff aria-hidden="true" className="size-3.5" />
          )}
          <span>{snap.video ? "Camera on" : "Camera"}</span>
        </Button>

        <Button
          type="button"
          size="sm"
          variant={snap.screen ? "default" : "secondary"}
          className="h-8 gap-1.5 rounded-full px-3 text-xs"
          onClick={() => void toggleScreen()}
        >
          {snap.screen ? (
            <MonitorOff aria-hidden="true" className="size-3.5" />
          ) : (
            <Monitor aria-hidden="true" className="size-3.5" />
          )}
          <span>{snap.screen ? "Stop share" : "Share screen"}</span>
        </Button>

        <Button
          type="button"
          size="sm"
          variant={snap.deafened ? "destructive" : "secondary"}
          className="h-8 gap-1.5 rounded-full px-3 text-xs"
          title={snap.deafened ? "Undeafen audio" : "Deafen incoming audio"}
          onClick={toggleDeafen}
        >
          {snap.deafened ? (
            <HeadphoneOff aria-hidden="true" className="size-3.5" />
          ) : (
            <Headphones aria-hidden="true" className="size-3.5" />
          )}
          <span className="hidden sm:inline">{snap.deafened ? "Deafened" : "Audio"}</span>
        </Button>

        <label
          data-slot="call-buffer-mode"
          title="Call jitter buffer preset — increase if audio sounds choppy on slow or mesh links"
          className="bg-secondary text-secondary-foreground inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-xs"
        >
          <Activity aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
          <span className="text-muted-foreground hidden sm:inline">Buffer</span>
          <select
            aria-label="Call buffer mode"
            value={bufferMode}
            onChange={(e) => {
              if (isCallBufferMode(e.target.value)) {
                setBufferMode(e.target.value);
              }
            }}
            className="bg-transparent pr-1 text-xs font-medium outline-none"
          >
            {CALL_BUFFER_MODES.map((mode) => {
              const preset = CALL_BUFFER_PRESETS[mode];
              return (
                <option key={mode} value={mode} className="bg-popover text-popover-foreground">
                  {preset.adaptive
                    ? `${preset.label} (adaptive)`
                    : `${preset.label} (${preset.initialTargetMs}ms)`}
                </option>
              );
            })}
          </select>
        </label>

        <Button
          type="button"
          size="sm"
          variant="destructive"
          className="h-8 gap-1.5 rounded-full px-3.5 text-xs"
          onClick={leaveCall}
        >
          <PhoneOff aria-hidden="true" className="size-3.5" />
          <span>Leave</span>
        </Button>
      </div>
    </section>
  );
}
