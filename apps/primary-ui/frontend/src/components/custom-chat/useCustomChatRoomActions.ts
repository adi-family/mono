import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";

import { stopConversation } from "../../lib/app-chat";
import { errorText } from "../../lib/app-chat-errors";
import { chatQueryKeys } from "../../lib/app-chat-queries";
import {
  agentRunningKey,
  deleteCustomChat,
  reactToCustomChatMessage,
  removeSavedCustomChat,
  toggleMessageReactionOptimistically,
  updateCustomChat,
  type CustomChatRoom,
  type CustomChatRoomView,
} from "../../lib/custom-chats";

export function useCustomChatRoomActions({
  roomId,
  source,
  room,
  runningAgents,
  effectiveViewerId,
  refetchRoom,
  discardComposer,
  setSendError,
}: {
  roomId: string;
  source?: string;
  room: CustomChatRoom | undefined;
  runningAgents: readonly string[];
  effectiveViewerId: string | null;
  refetchRoom: () => Promise<unknown>;
  discardComposer: () => void;
  setSendError: (err: string | null) => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [stopping, setStopping] = useState(false);
  const [savingMeta, setSavingMeta] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [flashedMessageId, setFlashedMessageId] = useState<string | null>(null);
  const [reactingMessageId, setReactingMessageId] = useState<string | null>(null);

  const copyTimerRef = useRef<number | null>(null);
  const flashTimerRef = useRef<number | null>(null);

  // Keep latest values in refs so callbacks passed to memoized message rows and header stay
  // referentially stable across polls and state updates.
  const latestRef = useRef({
    room,
    source,
    runningAgents,
    effectiveViewerId,
    stopping,
    savingMeta,
    refetchRoom,
    discardComposer,
    setSendError,
  });
  latestRef.current = {
    room,
    source,
    runningAgents,
    effectiveViewerId,
    stopping,
    savingMeta,
    refetchRoom,
    discardComposer,
    setSendError,
  };

  useEffect(() => {
    setStopping(false);
    setFlashedMessageId(null);
    setReactingMessageId(null);
  }, [roomId, source]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    },
    [],
  );

  const flashCopied = useCallback((key: string) => {
    setCopiedKey(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
      copyTimerRef.current = null;
    }, 1500);
  }, []);

  const scrollToMessage = useCallback((id: string) => {
    const target = document.getElementById(id);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    setFlashedMessageId(id);
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => {
      setFlashedMessageId((current) => (current === id ? null : current));
      flashTimerRef.current = null;
    }, 1800);
  }, []);

  const handleStopRunningAgents = useCallback(async () => {
    const {
      room: curRoom,
      stopping: curStopping,
      runningAgents: curRunning,
      source: curSource,
      refetchRoom: curRefetch,
      setSendError: curSetSendError,
    } = latestRef.current;
    if (!curRoom || curStopping || curRunning.length === 0) return;
    const runningSet = new Set(curRunning.map((key) => key.toLowerCase()));
    const linksToStop = (curRoom.agent_links ?? []).filter((link) =>
      runningSet.has(agentRunningKey(link.agent, link.source).toLowerCase()),
    );
    if (linksToStop.length === 0) return;
    setStopping(true);
    curSetSendError(null);
    try {
      const results = await Promise.allSettled(
        linksToStop.map((link) =>
          stopConversation({
            agent: link.agent,
            runId: link.run_id,
            source: link.source ?? curSource,
          }),
        ),
      );
      const failures = results
        .filter((res): res is PromiseRejectedResult => res.status === "rejected")
        .map((res) => errorText(res.reason));
      if (failures.length > 0) {
        curSetSendError(`Could not stop all running agents: ${failures.join("; ")}`);
      }
      await curRefetch();
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(curSource) });
    } finally {
      setStopping(false);
    }
  }, [queryClient]);

  const handleToggleReaction = useCallback(
    async (messageId: string, emoji: string) => {
      const {
        room: curRoom,
        source: curSource,
        effectiveViewerId: curViewerId,
        setSendError: curSetSendError,
      } = latestRef.current;
      if (!curRoom) return;
      const trimmedEmoji = emoji.trim();
      if (!trimmedEmoji) return;
      const targetRoomId = curRoom.id;
      const targetSource = curSource;
      const queryKey = chatQueryKeys.customChat(targetRoomId, targetSource);
      const previous = queryClient.getQueryData<CustomChatRoomView>(queryKey);
      const viewer = curViewerId || (targetSource ? "" : "local");
      if (previous && viewer) {
        queryClient.setQueryData(
          queryKey,
          toggleMessageReactionOptimistically(previous, messageId, trimmedEmoji, viewer),
        );
      }
      curSetSendError(null);
      try {
        const updated = await reactToCustomChatMessage(
          { id: targetRoomId, message_id: messageId, emoji: trimmedEmoji },
          targetSource,
        );
        queryClient.setQueryData(queryKey, updated);
      } catch (error) {
        if (previous) queryClient.setQueryData(queryKey, previous);
        curSetSendError(errorText(error));
      }
    },
    [queryClient],
  );

  const handleSaveTitle = useCallback(
    async (nextTitle: string) => {
      const {
        room: curRoom,
        source: curSource,
        savingMeta: curSavingMeta,
        setSendError: curSetSendError,
      } = latestRef.current;
      if (!curRoom || curSavingMeta) return;
      const next = nextTitle.trim();
      if (next && next === curRoom.title) return;
      setSavingMeta(true);
      curSetSendError(null);
      try {
        const updated = await updateCustomChat({ id: curRoom.id, title: next }, curSource);
        queryClient.setQueryData(chatQueryKeys.customChat(curRoom.id, curSource), updated);
        void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(curSource) });
      } catch (error) {
        curSetSendError(errorText(error));
      } finally {
        setSavingMeta(false);
      }
    },
    [queryClient],
  );

  const handleToggleHidden = useCallback(async () => {
    const {
      room: curRoom,
      source: curSource,
      savingMeta: curSavingMeta,
      setSendError: curSetSendError,
    } = latestRef.current;
    if (!curRoom || curSavingMeta) return;
    const nextHidden = !curRoom.hidden;
    setSavingMeta(true);
    curSetSendError(null);
    try {
      const updated = await updateCustomChat({ id: curRoom.id, hidden: nextHidden }, curSource);
      queryClient.setQueryData(chatQueryKeys.customChat(curRoom.id, curSource), updated);
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(curSource) });
      if (nextHidden) navigate("/chats", { replace: true });
    } catch (error) {
      curSetSendError(errorText(error));
    } finally {
      setSavingMeta(false);
    }
  }, [navigate, queryClient]);

  const handleDeleteRoom = useCallback(async () => {
    const {
      room: curRoom,
      source: curSource,
      savingMeta: curSavingMeta,
      discardComposer: curDiscard,
      setSendError: curSetSendError,
    } = latestRef.current;
    if (!curRoom || curSavingMeta) return;
    setSavingMeta(true);
    curSetSendError(null);
    try {
      await deleteCustomChat(curRoom.id, curSource);
      removeSavedCustomChat(curRoom.id, curSource);
      curDiscard();
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(curSource) });
      navigate("/chats", { replace: true });
      // Dropped any earlier, the chat would be asked for again by this page, which still shows it.
      queryClient.removeQueries({ queryKey: chatQueryKeys.customChat(curRoom.id, curSource) });
    } catch (error) {
      curSetSendError(errorText(error));
      setSavingMeta(false);
    }
  }, [navigate, queryClient]);

  return {
    stopping,
    savingMeta,
    setSavingMeta,
    copiedKey,
    flashCopied,
    flashedMessageId,
    scrollToMessage,
    reactingMessageId,
    setReactingMessageId,
    handleStopRunningAgents,
    handleToggleReaction,
    handleSaveTitle,
    handleToggleHidden,
    handleDeleteRoom,
  };
}
