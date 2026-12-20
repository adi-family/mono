import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { CallClient, type CallSnapshot, type DecodedVisualFrame } from "./call-client";
import { listActiveCalls, type ActiveCallRoom } from "./call-protocol";

export interface ActiveCallSession {
  roomKey: string;
  title: string;
  href: string;
  startedAt: number;
  snapshot: CallSnapshot;
}

type VisualFrameListener = (frame: DecodedVisualFrame) => void;

interface CallContextValue {
  activeCall: ActiveCallSession | null;
  activeRoomsByKey: Map<string, ActiveCallRoom>;
  joinCall: (opts: {
    roomKey: string;
    title: string;
    href: string;
    withVideo?: boolean;
  }) => Promise<void>;
  leaveCall: () => void;
  toggleMute: () => void;
  toggleDeafen: () => void;
  toggleVideo: () => Promise<void>;
  toggleScreen: () => Promise<void>;
  subscribeVisualFrames: (listener: VisualFrameListener) => () => void;
}

const CallContext = createContext<CallContextValue | null>(null);

const ACTIVE_CALLS_QUERY_KEY = ["adi-active-calls"] as const;

const initialSnapshot: CallSnapshot = {
  status: "connecting",
  self: null,
  participants: [],
  muted: false,
  deafened: false,
  video: false,
  screen: false,
  speaking: false,
  localVideoStream: null,
  localScreenStream: null,
  error: null,
  micNotice: null,
};

export function CallProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [activeCall, setActiveCall] = useState<ActiveCallSession | null>(null);
  const clientRef = useRef<CallClient | null>(null);
  const listenersRef = useRef(new Set<VisualFrameListener>());

  const activeRoomsQuery = useQuery({
    queryKey: ACTIVE_CALLS_QUERY_KEY,
    queryFn: ({ signal }) => listActiveCalls(signal),
    refetchInterval: 4_000,
    retry: false,
  });

  const activeRoomsByKey = useMemo(() => {
    const map = new Map<string, ActiveCallRoom>();
    for (const room of activeRoomsQuery.data ?? []) {
      map.set(room.room, room);
    }
    return map;
  }, [activeRoomsQuery.data]);

  const leaveCall = useCallback(() => {
    clientRef.current?.disconnect();
    clientRef.current = null;
    setActiveCall(null);
    void queryClient.invalidateQueries({ queryKey: ACTIVE_CALLS_QUERY_KEY });
  }, [queryClient]);

  useEffect(() => () => clientRef.current?.disconnect(), []);

  const joinCall = useCallback(
    async (opts: { roomKey: string; title: string; href: string; withVideo?: boolean }) => {
      // Tear down any previous call cleanly before switching rooms.
      if (clientRef.current) {
        clientRef.current.disconnect();
        clientRef.current = null;
      }

      const startedAt = Date.now();
      setActiveCall({
        roomKey: opts.roomKey,
        title: opts.title,
        href: opts.href,
        startedAt,
        snapshot: initialSnapshot,
      });

      const client = new CallClient(
        (snapshot) => {
          setActiveCall((current) =>
            current && current.roomKey === opts.roomKey ? { ...current, snapshot } : current,
          );
        },
        (frame) => {
          if (listenersRef.current.size === 0) {
            frame.bitmap.close();
            return;
          }
          // Deliver the bitmap to listeners; the last listener (or after sync draw) closes it.
          try {
            for (const listener of listenersRef.current) {
              listener(frame);
            }
          } finally {
            frame.bitmap.close();
          }
        },
      );
      clientRef.current = client;
      await client.connect(opts.roomKey, { withVideo: opts.withVideo });
      void queryClient.invalidateQueries({ queryKey: ACTIVE_CALLS_QUERY_KEY });
    },
    [queryClient],
  );

  const toggleMute = useCallback(() => {
    if (!clientRef.current || !activeCall) return;
    clientRef.current.setMuted(!activeCall.snapshot.muted);
  }, [activeCall]);

  const toggleDeafen = useCallback(() => {
    if (!clientRef.current || !activeCall) return;
    clientRef.current.setDeafened(!activeCall.snapshot.deafened);
  }, [activeCall]);

  const toggleVideo = useCallback(async () => {
    if (!clientRef.current || !activeCall) return;
    await clientRef.current.setVideo(!activeCall.snapshot.video);
  }, [activeCall]);

  const toggleScreen = useCallback(async () => {
    if (!clientRef.current || !activeCall) return;
    await clientRef.current.setScreen(!activeCall.snapshot.screen);
  }, [activeCall]);

  const subscribeVisualFrames = useCallback((listener: VisualFrameListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const value = useMemo<CallContextValue>(
    () => ({
      activeCall,
      activeRoomsByKey,
      joinCall,
      leaveCall,
      toggleMute,
      toggleDeafen,
      toggleVideo,
      toggleScreen,
      subscribeVisualFrames,
    }),
    [
      activeCall,
      activeRoomsByKey,
      joinCall,
      leaveCall,
      toggleMute,
      toggleDeafen,
      toggleVideo,
      toggleScreen,
      subscribeVisualFrames,
    ],
  );

  return <CallContext.Provider value={value}>{children}</CallContext.Provider>;
}

export function useCall(): CallContextValue {
  const ctx = useContext(CallContext);
  if (!ctx) throw new Error("useCall must be used inside CallProvider.");
  return ctx;
}
