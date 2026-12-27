import { useEffect, useRef, useState } from "react";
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

  function flashCopied(key: string) {
    setCopiedKey(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
      copyTimerRef.current = null;
    }, 1500);
  }

  function scrollToMessage(id: string) {
    const target = document.getElementById(id);
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    setFlashedMessageId(id);
    if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    flashTimerRef.current = window.setTimeout(() => {
      setFlashedMessageId((current) => (current === id ? null : current));
      flashTimerRef.current = null;
    }, 1800);
  }

  async function handleStopRunningAgents() {
    if (!room || stopping || runningAgents.length === 0) return;
    const runningSet = new Set(runningAgents.map((key) => key.toLowerCase()));
    const linksToStop = (room.agent_links ?? []).filter((link) =>
      runningSet.has(agentRunningKey(link.agent, link.source).toLowerCase()),
    );
    if (linksToStop.length === 0) return;
    setStopping(true);
    setSendError(null);
    try {
      const results = await Promise.allSettled(
        linksToStop.map((link) =>
          stopConversation({
            agent: link.agent,
            runId: link.run_id,
            source: link.source ?? source,
          }),
        ),
      );
      const failures = results
        .filter((res): res is PromiseRejectedResult => res.status === "rejected")
        .map((res) => errorText(res.reason));
      if (failures.length > 0) {
        setSendError(`Could not stop all running agents: ${failures.join("; ")}`);
      }
      await refetchRoom();
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
    } finally {
      setStopping(false);
    }
  }

  async function handleToggleReaction(messageId: string, emoji: string) {
    if (!room) return;
    const trimmedEmoji = emoji.trim();
    if (!trimmedEmoji) return;
    const targetRoomId = room.id;
    const targetSource = source;
    const queryKey = chatQueryKeys.customChat(targetRoomId, targetSource);
    const previous = queryClient.getQueryData<CustomChatRoomView>(queryKey);
    const viewer = effectiveViewerId || (targetSource ? "" : "local");
    if (previous && viewer) {
      queryClient.setQueryData(
        queryKey,
        toggleMessageReactionOptimistically(previous, messageId, trimmedEmoji, viewer),
      );
    }
    setSendError(null);
    try {
      const updated = await reactToCustomChatMessage(
        { id: targetRoomId, message_id: messageId, emoji: trimmedEmoji },
        targetSource,
      );
      queryClient.setQueryData(queryKey, updated);
    } catch (error) {
      if (previous) queryClient.setQueryData(queryKey, previous);
      setSendError(errorText(error));
    }
  }

  async function handleSaveTitle(nextTitle: string) {
    if (!room || savingMeta) return;
    const next = nextTitle.trim();
    if (next && next === room.title) return;
    setSavingMeta(true);
    setSendError(null);
    try {
      const updated = await updateCustomChat({ id: room.id, title: next }, source);
      queryClient.setQueryData(chatQueryKeys.customChat(room.id, source), updated);
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
    } catch (error) {
      setSendError(errorText(error));
    } finally {
      setSavingMeta(false);
    }
  }

  async function handleToggleHidden() {
    if (!room || savingMeta) return;
    const nextHidden = !room.hidden;
    setSavingMeta(true);
    setSendError(null);
    try {
      const updated = await updateCustomChat({ id: room.id, hidden: nextHidden }, source);
      queryClient.setQueryData(chatQueryKeys.customChat(room.id, source), updated);
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
      if (nextHidden) navigate("/chats", { replace: true });
    } catch (error) {
      setSendError(errorText(error));
    } finally {
      setSavingMeta(false);
    }
  }

  async function handleDeleteRoom() {
    if (!room || savingMeta) return;
    setSavingMeta(true);
    setSendError(null);
    try {
      await deleteCustomChat(room.id, source);
      removeSavedCustomChat(room.id, source);
      discardComposer();
      await queryClient.invalidateQueries({ queryKey: chatQueryKeys.customChats(source) });
      navigate("/chats", { replace: true });
      // Dropped any earlier, the chat would be asked for again by this page, which still shows it.
      queryClient.removeQueries({ queryKey: chatQueryKeys.customChat(room.id, source) });
    } catch (error) {
      setSendError(errorText(error));
      setSavingMeta(false);
    }
  }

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
