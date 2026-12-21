import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useLocation } from "react-router-dom";
import { useQueries, useQueryClient } from "@tanstack/react-query";

import { appApiBase } from "./app-api";
import { useChatFleet } from "./app-chat-selection";
import {
  aggregateBufferStats,
  isCallBufferMode,
  type CallBufferMode,
  type CallBufferStats,
} from "./call-buffer";
import { CallClient, type CallSnapshot, type DecodedVisualFrame } from "./call-client";
import {
  MEDIA_KIND_SCREEN,
  MEDIA_KIND_VIDEO,
  callSourceFromHref,
  callTargetKey,
  listActiveCalls,
  normalizeCallSource,
  parseActiveCallsResponse,
  type ActiveCallRoom,
} from "./call-protocol";
import { useLiveEndpoints } from "./live-ws";

export interface ActiveCallSession {
  roomKey: string;
  source?: string;
  title: string;
  href: string;
  startedAt: number;
  snapshot: CallSnapshot;
}

type VisualFrameListener = (frame: DecodedVisualFrame) => void;

export interface VisualReplayTarget {
  kind: typeof MEDIA_KIND_VIDEO | typeof MEDIA_KIND_SCREEN;
  senderSlot: number;
}

interface CallContextValue {
  activeCall: ActiveCallSession | null;
  /** Local active rooms keyed by raw `roomKey` (kept for backward-compatible local lookups). */
  activeRoomsByKey: Map<string, ActiveCallRoom>;
  getActiveRoom: (roomKey: string, source?: string) => ActiveCallRoom | undefined;
  isCallActiveFor: (roomKey: string, source?: string) => boolean;
  displayName: string;
  renameSelf: (name: string) => void;
  joinCall: (opts: {
    roomKey: string;
    source?: string;
    title: string;
    href: string;
    withVideo?: boolean;
  }) => Promise<void>;
  leaveCall: () => void;
  reconnectCall: () => void;
  unlockAudio: () => Promise<void>;
  dismissError: () => void;
  toggleMute: () => void;
  toggleDeafen: () => void;
  toggleVideo: () => Promise<void>;
  toggleScreen: () => Promise<void>;
  setAudioInputDevice: (deviceId: string) => Promise<void>;
  setVideoInputDevice: (deviceId: string) => Promise<void>;
  setAudioOutputDevice: (deviceId: string) => Promise<void>;
  bufferMode: CallBufferMode;
  setBufferMode: (mode: CallBufferMode) => void;
  subscribeVisualFrames: (
    listener: VisualFrameListener,
    replayTarget?: VisualReplayTarget,
  ) => () => void;
}

interface CallStatsStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => CallBufferStats;
}

const CallContext = createContext<CallContextValue | null>(null);
const CallStatsContext = createContext<CallStatsStore | null>(null);

const BUFFER_MODE_STORAGE_KEY = "adi-call-buffer-mode";
const DISPLAY_NAME_STORAGE_KEY = "adi-call-display-name";
const ACTIVE_CALLS_FALLBACK_POLL_MS = 10_000;

function activeCallsQueryKey(source?: string) {
  return ["adi-active-calls", source ?? "local"] as const;
}

function isChatRoutePath(pathname: string): boolean {
  return (
    pathname === "/chats" ||
    pathname.startsWith("/chats/") ||
    pathname === "/interface" ||
    pathname.startsWith("/chat/")
  );
}

function loadStoredBufferMode(): CallBufferMode {
  try {
    const raw = window.localStorage.getItem(BUFFER_MODE_STORAGE_KEY);
    if (isCallBufferMode(raw)) return raw;
  } catch {
    /* ignore storage failures */
  }
  return "auto";
}

function loadStoredDisplayName(): string {
  try {
    return window.localStorage.getItem(DISPLAY_NAME_STORAGE_KEY)?.trim() || "";
  } catch {
    /* ignore storage failures */
  }
  return "";
}

function createInitialSnapshot(bufferMode: CallBufferMode): CallSnapshot {
  return {
    status: "connecting",
    self: null,
    participants: [],
    muted: false,
    deafened: false,
    video: false,
    screen: false,
    speaking: false,
    audioLocked: false,
    audioInputDeviceId: "",
    videoInputDeviceId: "",
    audioOutputDeviceId: "",
    localVideoStream: null,
    localScreenStream: null,
    error: null,
    micNotice: null,
    bufferMode,
    bufferStats: aggregateBufferStats(bufferMode, []),
  };
}

export function CallProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { pathname } = useLocation();
  const { sources, fleetNodes } = useChatFleet();

  const [activeCall, setActiveCall] = useState<ActiveCallSession | null>(null);
  const activeCallRef = useRef<ActiveCallSession | null>(activeCall);
  activeCallRef.current = activeCall;

  const [bufferMode, setBufferModeState] = useState<CallBufferMode>(loadStoredBufferMode);
  const bufferModeRef = useRef<CallBufferMode>(bufferMode);
  bufferModeRef.current = bufferMode;

  const [displayName, setDisplayNameState] = useState<string>(loadStoredDisplayName);
  const displayNameRef = useRef<string>(displayName);
  displayNameRef.current = displayName;

  const clientRef = useRef<CallClient | null>(null);
  const listenersRef = useRef(new Set<VisualFrameListener>());

  // Dedicated external store for 400ms buffer telemetry so stats ticks never re-render the
  // main CallContext consumers (sidebar rows, ChatHeader, FloatingCallBar, video grid).
  const bufferStatsRef = useRef<CallBufferStats>(aggregateBufferStats(bufferMode, []));
  const statsListenersRef = useRef(new Set<() => void>());
  const publishBufferStats = useCallback((next: CallBufferStats) => {
    bufferStatsRef.current = next;
    for (const listener of statsListenersRef.current) {
      listener();
    }
  }, []);

  const statsStore = useMemo<CallStatsStore>(
    () => ({
      subscribe: (listener) => {
        statsListenersRef.current.add(listener);
        return () => {
          statsListenersRef.current.delete(listener);
        };
      },
      getSnapshot: () => bufferStatsRef.current,
    }),
    [],
  );

  // Only watch active calls on chat routes or while a call is active (not globally on every route).
  const shouldWatchCalls = isChatRoutePath(pathname) || activeCall !== null;

  const watchedSources = useMemo<Array<string | undefined>>(() => {
    if (!shouldWatchCalls) return [];
    const lockedNodes = new Set(fleetNodes.filter((n) => n.locked).map((n) => n.node));
    const list: Array<string | undefined> = [undefined];
    const seen = new Set<string>();
    for (const node of sources.nodes) {
      const normalized = normalizeCallSource(node);
      if (normalized && !lockedNodes.has(normalized) && !seen.has(normalized)) {
        seen.add(normalized);
        list.push(normalized);
      }
    }
    const activeSource = activeCall?.source;
    if (activeSource && !lockedNodes.has(activeSource) && !seen.has(activeSource)) {
      seen.add(activeSource);
      list.push(activeSource);
    }
    return list;
  }, [shouldWatchCalls, sources.nodes, fleetNodes, activeCall?.source]);

  const liveEntries = useMemo(
    () =>
      watchedSources.map((source) => ({
        enabled: shouldWatchCalls,
        path: `${appApiBase(source)}/calls`,
        queryKey: activeCallsQueryKey(source),
        transform: parseActiveCallsResponse,
      })),
    [watchedSources, shouldWatchCalls],
  );
  const liveFlags = useLiveEndpoints(liveEntries);

  const activeRoomsQueries = useQueries({
    queries: watchedSources.map((source, index) => ({
      queryKey: activeCallsQueryKey(source),
      queryFn: ({ signal }: { signal: AbortSignal }) => listActiveCalls(signal, source),
      enabled: shouldWatchCalls,
      refetchInterval: liveFlags[index] ? false : ACTIVE_CALLS_FALLBACK_POLL_MS,
      retry: false,
    })),
  });

  const roomsDataSignature = activeRoomsQueries.map((q) => q.dataUpdatedAt).join(",");

  const { activeRoomsByKey, activeRoomsByScope } = useMemo(() => {
    const byKey = new Map<string, ActiveCallRoom>();
    const byScope = new Map<string, ActiveCallRoom>();
    for (let i = 0; i < watchedSources.length; i += 1) {
      const source = watchedSources[i];
      const rooms = activeRoomsQueries[i]?.data ?? [];
      for (const room of rooms) {
        byScope.set(callTargetKey(room.room, source), room);
        if (source === undefined) {
          byKey.set(room.room, room);
        }
      }
    }
    return { activeRoomsByKey: byKey, activeRoomsByScope: byScope };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchedSources, roomsDataSignature]);

  const getActiveRoom = useCallback(
    (roomKey: string, source?: string): ActiveCallRoom | undefined =>
      activeRoomsByScope.get(callTargetKey(roomKey, source)),
    [activeRoomsByScope],
  );

  const isCallActiveFor = useCallback(
    (roomKey: string, source?: string): boolean => {
      const normalized = normalizeCallSource(source);
      if (activeCall?.roomKey === roomKey && activeCall?.source === normalized) {
        return true;
      }
      return (
        (activeRoomsByScope.get(callTargetKey(roomKey, normalized))?.participants.length ?? 0) > 0
      );
    },
    [activeCall?.roomKey, activeCall?.source, activeRoomsByScope],
  );

  const renameSelf = useCallback((name: string) => {
    const clean = name.trim().slice(0, 64);
    if (!clean) return;
    setDisplayNameState(clean);
    displayNameRef.current = clean;
    try {
      window.localStorage.setItem(DISPLAY_NAME_STORAGE_KEY, clean);
    } catch {
      /* ignore storage failures */
    }
    clientRef.current?.rename(clean);
  }, []);

  const leaveCall = useCallback(() => {
    const prevSource = activeCallRef.current?.source;
    clientRef.current?.disconnect();
    clientRef.current = null;
    setActiveCall(null);
    publishBufferStats(aggregateBufferStats(bufferModeRef.current, []));
    void queryClient.invalidateQueries({ queryKey: activeCallsQueryKey(prevSource) });
  }, [publishBufferStats, queryClient]);

  const reconnectCall = useCallback(() => {
    clientRef.current?.reconnect();
  }, []);

  const unlockAudio = useCallback(async () => {
    await clientRef.current?.unlockAudio();
  }, []);

  const dismissError = useCallback(() => {
    clientRef.current?.clearError();
  }, []);

  useEffect(() => () => clientRef.current?.disconnect(), []);

  const joinCall = useCallback(
    async (opts: {
      roomKey: string;
      source?: string;
      title: string;
      href: string;
      withVideo?: boolean;
    }) => {
      const source = normalizeCallSource(opts.source ?? callSourceFromHref(opts.href));
      const current = activeCallRef.current;

      // Already connected/connecting to this exact room on this exact node: keep the call alive.
      if (
        current &&
        current.roomKey === opts.roomKey &&
        current.source === source &&
        clientRef.current
      ) {
        if (opts.withVideo && !current.snapshot.video) {
          await clientRef.current.setVideo(true);
        }
        return;
      }

      // Tear down any previous call cleanly before switching rooms.
      const prevSource = current?.source;
      if (clientRef.current) {
        clientRef.current.disconnect();
        clientRef.current = null;
      }

      const startedAt = Date.now();
      const mode = bufferModeRef.current;
      const initialStats = aggregateBufferStats(mode, []);
      publishBufferStats(initialStats);
      setActiveCall({
        roomKey: opts.roomKey,
        source,
        title: opts.title,
        href: opts.href,
        startedAt,
        snapshot: createInitialSnapshot(mode),
      });

      const client = new CallClient(
        (snapshot) => {
          if (clientRef.current !== client) return;
          setActiveCall((curr) =>
            curr && curr.roomKey === opts.roomKey && curr.source === source
              ? { ...curr, snapshot }
              : curr,
          );
        },
        (frame) => {
          if (clientRef.current !== client || listenersRef.current.size === 0) {
            frame.bitmap.close();
            return;
          }
          // Deliver the bitmap to listeners; close synchronously after canvas draw.
          try {
            for (const listener of listenersRef.current) {
              listener(frame);
            }
          } finally {
            frame.bitmap.close();
          }
        },
        (stats) => {
          if (clientRef.current !== client) return;
          publishBufferStats(stats);
        },
      );
      clientRef.current = client;
      client.setVisualConsumersActive(listenersRef.current.size > 0);

      await client.connect(opts.roomKey, {
        source,
        displayName: displayNameRef.current || undefined,
        withVideo: opts.withVideo,
        bufferMode: mode,
      });
      if (clientRef.current !== client) return;

      void queryClient.invalidateQueries({ queryKey: activeCallsQueryKey(source) });
      if (prevSource !== source) {
        void queryClient.invalidateQueries({ queryKey: activeCallsQueryKey(prevSource) });
      }
    },
    [publishBufferStats, queryClient],
  );

  const toggleMute = useCallback(() => {
    const curr = activeCallRef.current;
    if (!clientRef.current || !curr) return;
    clientRef.current.setMuted(!curr.snapshot.muted);
  }, []);

  const toggleDeafen = useCallback(() => {
    const curr = activeCallRef.current;
    if (!clientRef.current || !curr) return;
    clientRef.current.setDeafened(!curr.snapshot.deafened);
  }, []);

  const toggleVideo = useCallback(async () => {
    const curr = activeCallRef.current;
    if (!clientRef.current || !curr) return;
    await clientRef.current.setVideo(!curr.snapshot.video);
  }, []);

  const toggleScreen = useCallback(async () => {
    const curr = activeCallRef.current;
    if (!clientRef.current || !curr) return;
    await clientRef.current.setScreen(!curr.snapshot.screen);
  }, []);

  const setAudioInputDevice = useCallback(async (deviceId: string) => {
    await clientRef.current?.setAudioInputDevice(deviceId);
  }, []);

  const setVideoInputDevice = useCallback(async (deviceId: string) => {
    await clientRef.current?.setVideoInputDevice(deviceId);
  }, []);

  const setAudioOutputDevice = useCallback(async (deviceId: string) => {
    await clientRef.current?.setAudioOutputDevice(deviceId);
  }, []);

  const setBufferMode = useCallback((mode: CallBufferMode) => {
    setBufferModeState(mode);
    bufferModeRef.current = mode;
    try {
      window.localStorage.setItem(BUFFER_MODE_STORAGE_KEY, mode);
    } catch {
      /* ignore storage failures */
    }
    clientRef.current?.setBufferMode(mode);
  }, []);

  const subscribeVisualFrames = useCallback(
    (listener: VisualFrameListener, replayTarget?: VisualReplayTarget) => {
      listenersRef.current.add(listener);
      clientRef.current?.setVisualConsumersActive(true);
      if (replayTarget) {
        clientRef.current?.replayVisual(replayTarget.kind, replayTarget.senderSlot);
      }
      return () => {
        listenersRef.current.delete(listener);
        clientRef.current?.setVisualConsumersActive(listenersRef.current.size > 0);
      };
    },
    [],
  );

  const value = useMemo<CallContextValue>(
    () => ({
      activeCall,
      activeRoomsByKey,
      getActiveRoom,
      isCallActiveFor,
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
      subscribeVisualFrames,
    }),
    [
      activeCall,
      activeRoomsByKey,
      getActiveRoom,
      isCallActiveFor,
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
      subscribeVisualFrames,
    ],
  );

  return (
    <CallStatsContext.Provider value={statsStore}>
      <CallContext.Provider value={value}>{children}</CallContext.Provider>
    </CallStatsContext.Provider>
  );
}

export function useCall(): CallContextValue {
  const ctx = useContext(CallContext);
  if (!ctx) throw new Error("useCall must be used inside CallProvider.");
  return ctx;
}

export function useCallBufferStats(): CallBufferStats {
  const store = useContext(CallStatsContext);
  if (!store) throw new Error("useCallBufferStats must be used inside CallProvider.");
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
