import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  Check,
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
  Pencil,
  PhoneCall,
  PhoneOff,
  RefreshCw,
  SlidersHorizontal,
  Video,
  VideoOff,
  Volume2,
  X,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import {
  CALL_BUFFER_MODES,
  CALL_BUFFER_PRESETS,
  isCallBufferMode,
  type CallBufferMode,
} from "../../lib/call-buffer";
import { useCall, useCallBufferStats } from "../../lib/call-context";
import {
  MEDIA_KIND_SCREEN,
  MEDIA_KIND_VIDEO,
  callSourceFromHref,
  normalizeCallSource,
  type CallPeerInfo,
} from "../../lib/call-protocol";
import { chatQueryKeys } from "../../lib/app-chat-queries";
import {
  getUserProfile,
  indexUserProfiles,
  listUserProfiles,
  savedUserProfile,
  savedUserProfiles,
} from "../../lib/user-profiles";
import { UserAvatar } from "../UserAvatar";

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

function supportsDisplayMedia(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function"
  );
}

function supportsSpeakerSelect(): boolean {
  if (typeof window === "undefined") return false;
  return (
    (typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype) ||
    (typeof AudioContext !== "undefined" && "setSinkId" in AudioContext.prototype)
  );
}

function CallBufferBadge({
  bufferMode,
  hasParticipants,
}: {
  bufferMode: CallBufferMode;
  hasParticipants: boolean;
}) {
  const stats = useCallBufferStats();
  if (stats.state === "idle" && !hasParticipants) return null;

  return (
    <span
      data-slot="call-buffer-indicator"
      title={`Audio jitter buffer (${CALL_BUFFER_PRESETS[bufferMode].label}): ${stats.bufferedMs}ms buffered / ${stats.targetMs}ms target · jitter ${stats.jitterMs}ms · underruns ${stats.underruns}`}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium tabular-nums",
        stats.state === "buffering"
          ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
          : "bg-muted text-muted-foreground",
      )}
    >
      <Activity
        aria-hidden="true"
        className={cn("size-2.5", stats.state === "buffering" && "animate-pulse")}
      />
      {stats.state === "buffering"
        ? `Buffering… ${stats.bufferedMs}/${stats.targetMs}ms`
        : `${stats.bufferedMs || stats.targetMs}ms buf`}
    </span>
  );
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
    return subscribeVisualFrames(
      (frame) => {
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
      },
      { kind, senderSlot },
    );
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
  id,
  name,
  avatar,
  avatarSource,
  muted,
  speaking,
  video,
  screen,
  isSelf,
  slot,
  localVideoStream,
}: {
  id: string;
  name: string;
  avatar?: string;
  avatarSource?: string;
  muted: boolean;
  speaking: boolean;
  video: boolean;
  screen: boolean;
  isSelf: boolean;
  slot: number;
  localVideoStream?: MediaStream | null;
}) {
  // Never render "You (You)" when the server fallback name is already "You".
  const showYouSuffix = isSelf && name.trim().toLowerCase() !== "you";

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
      ) : avatar ? (
        <UserAvatar
          id={id}
          label={name}
          avatar={avatar}
          source={avatarSource}
          size="lg"
          className={cn("transition-transform", speaking && "scale-105 ring-2 ring-emerald-500/60")}
        />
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
          {showYouSuffix ? " (You)" : ""}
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
  source,
  title,
  href,
}: {
  roomKey: string;
  source?: string;
  title: string;
  href: string;
}) {
  const {
    activeCall,
    getActiveRoom,
    displayName,
    renameSelf,
    joinCall,
    leaveCall,
    reconnectCall,
    unlockAudio,
    dismissError,
    toggleMute,
    toggleDeafen,
    toggleVideo,
    toggleScreen,
    setAudioInputDevice,
    setVideoInputDevice,
    setAudioOutputDevice,
    bufferMode,
    setBufferMode,
  } = useCall();

  const resolvedSource = normalizeCallSource(source ?? callSourceFromHref(href));
  const [collapsed, setCollapsed] = useState(false);
  const [expandedStage, setExpandedStage] = useState(false);
  const [selectedScreenKey, setSelectedScreenKey] = useState<string | null>(null);
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [now, setNow] = useState(Date.now);

  const isInThisCall = activeCall?.roomKey === roomKey && activeCall?.source === resolvedSource;
  const remoteActiveRoom = getActiveRoom(roomKey, resolvedSource);
  const profilesQuery = useQuery({
    queryKey: chatQueryKeys.userProfiles(resolvedSource),
    queryFn: ({ signal }) => listUserProfiles(signal, resolvedSource),
    enabled: isInThisCall,
    staleTime: 30_000,
    retry: false,
    initialData: () => savedUserProfiles(resolvedSource)?.data,
    initialDataUpdatedAt: () => savedUserProfiles(resolvedSource)?.savedAt,
  });
  const localProfileQuery = useQuery({
    queryKey: chatQueryKeys.userProfile(undefined),
    queryFn: ({ signal }) => getUserProfile(signal, undefined),
    enabled: isInThisCall && resolvedSource !== undefined,
    staleTime: 30_000,
    retry: false,
    initialData: () => savedUserProfile(undefined)?.data,
    initialDataUpdatedAt: () => savedUserProfile(undefined)?.savedAt,
  });
  const profilesById = useMemo(() => indexUserProfiles(profilesQuery.data), [profilesQuery.data]);
  const localAvatarFallback =
    resolvedSource !== undefined ? localProfileQuery.data?.avatar : undefined;
  const canShareScreen = useMemo(() => supportsDisplayMedia(), []);
  const canSelectSpeaker = useMemo(() => supportsSpeakerSelect(), []);

  useEffect(() => {
    if (!isInThisCall) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isInThisCall]);

  // Escape key closes expanded stage.
  useEffect(() => {
    if (!expandedStage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setExpandedStage(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expandedStage]);

  // Refresh media device list when the device picker is open.
  useEffect(() => {
    if (!devicesOpen || !navigator.mediaDevices?.enumerateDevices) return;
    let cancelled = false;
    const loadDevices = async () => {
      try {
        const list = await navigator.mediaDevices.enumerateDevices();
        if (!cancelled) setDevices(list);
      } catch {
        /* ignore */
      }
    };
    void loadDevices();
    navigator.mediaDevices.addEventListener?.("devicechange", loadDevices);
    return () => {
      cancelled = true;
      navigator.mediaDevices.removeEventListener?.("devicechange", loadDevices);
    };
  }, [devicesOpen]);

  const screenSharers = useMemo(() => {
    if (!isInThisCall || !activeCall)
      return [] as Array<{ key: string; isSelf: boolean; slot: number; name: string }>;
    const list: Array<{ key: string; isSelf: boolean; slot: number; name: string }> = [];
    if (activeCall.snapshot.screen) {
      list.push({
        key: "self",
        isSelf: true,
        slot: activeCall.snapshot.self?.slot ?? 0,
        name: activeCall.snapshot.self?.name ?? (displayName || "You"),
      });
    }
    for (const peer of activeCall.snapshot.participants) {
      if (peer.screen) {
        list.push({ key: `peer-${peer.slot}`, isSelf: false, slot: peer.slot, name: peer.name });
      }
    }
    return list;
  }, [isInThisCall, activeCall, displayName]);

  // Keep selected screen sharer valid as sharers come and go.
  const primaryScreen = useMemo(() => {
    if (screenSharers.length === 0) return undefined;
    if (selectedScreenKey) {
      const match = screenSharers.find((s) => s.key === selectedScreenKey);
      if (match) return match;
    }
    return screenSharers[0];
  }, [screenSharers, selectedScreenKey]);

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
            onClick={() => void joinCall({ roomKey, source: resolvedSource, title, href })}
          >
            Join call
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 gap-1 px-2.5 text-xs"
            onClick={() =>
              void joinCall({ roomKey, source: resolvedSource, title, href, withVideo: true })
            }
          >
            <Video aria-hidden="true" className="size-3" />
            <span>Join with video</span>
          </Button>
        </div>
      </div>
    );
  }

  const snap = activeCall.snapshot;
  const selfName = snap.self?.name ?? (displayName || "You");
  const selfSlot = snap.self?.slot ?? 0;
  const totalCount = 1 + snap.participants.length;
  const duration = formatDuration(now - activeCall.startedAt);

  const audioInputs = devices.filter((d) => d.kind === "audioinput");
  const videoInputs = devices.filter((d) => d.kind === "videoinput");
  const audioOutputs = devices.filter((d) => d.kind === "audiooutput");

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

  const commitRename = () => {
    const clean = draftName.trim();
    if (clean) {
      renameSelf(clean);
    }
    setEditingName(false);
  };

  return (
    <>
      {expandedStage && (
        <div
          data-slot="call-stage-backdrop"
          aria-hidden="true"
          className="fixed inset-0 z-40 bg-black/60 backdrop-blur-xs"
          onClick={() => setExpandedStage(false)}
        />
      )}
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
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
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
            {snap.status === "connected" && (
              <CallBufferBadge
                bufferMode={snap.bufferMode}
                hasParticipants={snap.participants.length > 0}
              />
            )}
            {snap.audioLocked && (
              <Button
                type="button"
                size="sm"
                className="h-6 gap-1 rounded-full bg-amber-500 px-2.5 text-[11px] font-medium text-white hover:bg-amber-600"
                onClick={() => void unlockAudio()}
              >
                <Volume2 aria-hidden="true" className="size-3" />
                <span>Tap to enable audio</span>
              </Button>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {editingName ? (
              <form
                className="flex items-center gap-1"
                onSubmit={(e) => {
                  e.preventDefault();
                  commitRename();
                }}
              >
                <input
                  type="text"
                  aria-label="Your call display name"
                  value={draftName}
                  maxLength={64}
                  autoFocus
                  placeholder="Your name"
                  onChange={(e) => setDraftName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.stopPropagation();
                      setEditingName(false);
                    }
                  }}
                  className="bg-background border-border h-6 w-28 rounded-md border px-2 text-xs outline-none focus:ring-1"
                />
                <Button
                  type="submit"
                  variant="ghost"
                  size="icon"
                  className="size-6"
                  aria-label="Save display name"
                >
                  <Check aria-hidden="true" className="size-3 text-emerald-500" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6"
                  aria-label="Cancel rename"
                  onClick={() => setEditingName(false)}
                >
                  <X aria-hidden="true" className="size-3" />
                </Button>
              </form>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-foreground h-7 gap-1 px-2 text-[11px]"
                title="Change your call display name"
                onClick={() => {
                  setDraftName(selfName === "You" ? "" : selfName);
                  setEditingName(true);
                }}
              >
                <Pencil aria-hidden="true" className="size-2.5" />
                <span className="hidden max-w-24 truncate sm:inline">{selfName}</span>
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-7"
              aria-label={expandedStage ? "Exit fullscreen" : "Expand call stage"}
              title={expandedStage ? "Exit fullscreen (Esc)" : "Expand call stage"}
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
          <div className="space-y-1 px-4 pb-1.5 text-[11px]">
            {snap.error && (
              <div
                role="alert"
                className="bg-destructive/10 text-destructive flex items-center justify-between gap-2 rounded-md px-2.5 py-1"
              >
                <span className="min-w-0 flex-1">{snap.error}</span>
                <button
                  type="button"
                  aria-label="Dismiss error"
                  className="hover:bg-destructive/15 shrink-0 rounded p-0.5"
                  onClick={dismissError}
                >
                  <X aria-hidden="true" className="size-3" />
                </button>
              </div>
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
                  <RemoteVisualCanvas
                    key={`screen-${primaryScreen.slot}`}
                    senderSlot={primaryScreen.slot}
                    kind={MEDIA_KIND_SCREEN}
                  />
                )}
                <div className="absolute top-2 right-2 left-2 flex flex-wrap items-center gap-1.5">
                  {screenSharers.length > 1 ? (
                    screenSharers.map((sharer) => {
                      const active = sharer.key === primaryScreen.key;
                      return (
                        <button
                          key={sharer.key}
                          type="button"
                          onClick={() => setSelectedScreenKey(sharer.key)}
                          className={cn(
                            "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium backdrop-blur-sm transition-colors",
                            active
                              ? "bg-emerald-600 text-white shadow-sm"
                              : "bg-background/80 text-foreground hover:bg-background",
                          )}
                        >
                          <Monitor aria-hidden="true" className="size-3" />
                          <span>{sharer.isSelf ? "Your screen" : `${sharer.name}’s screen`}</span>
                        </button>
                      );
                    })
                  ) : (
                    <div className="bg-background/80 text-foreground inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium backdrop-blur-sm">
                      <Monitor aria-hidden="true" className="size-3 text-emerald-500" />
                      <span>
                        {primaryScreen.isSelf
                          ? "You are sharing your screen"
                          : `${primaryScreen.name}’s screen`}
                      </span>
                    </div>
                  )}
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
              {allPeers.map(({ isSelf, peer }) => {
                const profile = profilesById.get(peer.id.toLowerCase());
                const peerAvatar = profile?.avatar ?? (isSelf ? localAvatarFallback : undefined);
                const peerAvatarSource = profile?.avatar
                  ? resolvedSource
                  : isSelf && localAvatarFallback
                    ? undefined
                    : resolvedSource;
                return (
                  <ParticipantTile
                    key={isSelf ? "self" : `peer-${peer.slot}`}
                    id={peer.id}
                    name={peer.name}
                    avatar={peerAvatar}
                    avatarSource={peerAvatarSource}
                    muted={peer.muted}
                    speaking={peer.speaking}
                    video={peer.video}
                    screen={peer.screen}
                    isSelf={isSelf}
                    slot={peer.slot}
                    localVideoStream={isSelf ? snap.localVideoStream : undefined}
                  />
                );
              })}
            </div>
          </div>
        )}

        {/* Device picker drawer */}
        {devicesOpen && (
          <div
            data-slot="call-device-picker"
            className="border-border/60 bg-muted/40 flex flex-wrap items-center justify-center gap-3 border-t px-3 py-2 text-xs"
          >
            <label className="flex items-center gap-1.5">
              <Mic aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
              <span className="text-muted-foreground">Mic</span>
              <select
                aria-label="Microphone device"
                value={snap.audioInputDeviceId}
                onChange={(e) => void setAudioInputDevice(e.target.value)}
                className="bg-background border-border h-7 max-w-44 rounded-md border px-2 text-xs outline-none"
              >
                <option value="">System default</option>
                {audioInputs.map((d, idx) => (
                  <option key={d.deviceId || `mic-${idx}`} value={d.deviceId}>
                    {d.label || `Microphone ${idx + 1}`}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center gap-1.5">
              <Video aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
              <span className="text-muted-foreground">Camera</span>
              <select
                aria-label="Camera device"
                value={snap.videoInputDeviceId}
                onChange={(e) => void setVideoInputDevice(e.target.value)}
                className="bg-background border-border h-7 max-w-44 rounded-md border px-2 text-xs outline-none"
              >
                <option value="">System default</option>
                {videoInputs.map((d, idx) => (
                  <option key={d.deviceId || `cam-${idx}`} value={d.deviceId}>
                    {d.label || `Camera ${idx + 1}`}
                  </option>
                ))}
              </select>
            </label>

            {canSelectSpeaker && (
              <label className="flex items-center gap-1.5">
                <Volume2 aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
                <span className="text-muted-foreground">Speaker</span>
                <select
                  aria-label="Speaker output device"
                  value={snap.audioOutputDeviceId}
                  onChange={(e) => void setAudioOutputDevice(e.target.value)}
                  className="bg-background border-border h-7 max-w-44 rounded-md border px-2 text-xs outline-none"
                >
                  <option value="">System default</option>
                  {audioOutputs.map((d, idx) => (
                    <option key={d.deviceId || `spk-${idx}`} value={d.deviceId}>
                      {d.label || `Speaker ${idx + 1}`}
                    </option>
                  ))}
                </select>
              </label>
            )}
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
            disabled={snap.status === "error"}
            disabledReason="Reconnect to use the camera."
            onClick={() => void toggleVideo()}
          >
            {snap.video ? (
              <Video aria-hidden="true" className="size-3.5" />
            ) : (
              <VideoOff aria-hidden="true" className="size-3.5" />
            )}
            <span>{snap.video ? "Camera on" : "Camera"}</span>
          </Button>

          {canShareScreen && (
            <Button
              type="button"
              size="sm"
              variant={snap.screen ? "default" : "secondary"}
              className="h-8 gap-1.5 rounded-full px-3 text-xs"
              disabled={snap.status === "error"}
              disabledReason="Reconnect to share your screen."
              onClick={() => void toggleScreen()}
            >
              {snap.screen ? (
                <MonitorOff aria-hidden="true" className="size-3.5" />
              ) : (
                <Monitor aria-hidden="true" className="size-3.5" />
              )}
              <span>{snap.screen ? "Stop share" : "Share screen"}</span>
            </Button>
          )}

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

          <Button
            type="button"
            size="sm"
            variant={devicesOpen ? "default" : "secondary"}
            className="h-8 gap-1.5 rounded-full px-2.5 text-xs"
            title="Choose microphone, camera, or speaker"
            aria-expanded={devicesOpen}
            onClick={() => setDevicesOpen((v) => !v)}
          >
            <SlidersHorizontal aria-hidden="true" className="size-3.5" />
            <span className="hidden sm:inline">Devices</span>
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
    </>
  );
}
