import { useCallback, useEffect, useMemo, useState, type RefObject } from "react";

import type { ChatMentionTarget } from "../ChatMarkdown";
import { serializeRichComposer } from "../RichComposerInput";
import { useMessageMentions } from "../../lib/custom-chat-composer";
import {
  detectCustomChatAtMention,
  participantMentionHandle,
  type CustomChatRoom,
} from "../../lib/custom-chats";
import { resolveUserDisplay, type UserProfile } from "../../lib/user-profiles";

export interface MentionOption {
  handle: string;
  label: string;
  kind: "all" | "agent" | "user";
  subtitle?: string;
  userId?: string;
  avatar?: string;
}

/**
 * Compute the caret's character offset in the serialized plain text of `RichComposerInput`.
 * Falls back to `fallbackLength` when the selection is outside the editor.
 */
function richComposerCaretOffset(root: HTMLElement | null, fallbackLength: number): number {
  if (!root) return fallbackLength;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return fallbackLength;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.endContainer)) return fallbackLength;
  try {
    const prefixRange = root.ownerDocument.createRange();
    prefixRange.setStart(root, 0);
    prefixRange.setEnd(range.endContainer, range.endOffset);
    const temp = root.ownerDocument.createElement("div");
    temp.appendChild(prefixRange.cloneContents());
    return serializeRichComposer(temp).length;
  } catch {
    return fallbackLength;
  }
}

export function useCustomChatMentions({
  roomId,
  source,
  room,
  draft,
  setDraft,
  composerRef,
  focusComposer,
  profilesById,
  effectiveViewerId,
  askingUser,
}: {
  roomId: string;
  source?: string;
  room: CustomChatRoom | undefined;
  draft: string;
  setDraft: (value: string | ((prev: string) => string)) => void;
  composerRef: RefObject<HTMLDivElement | null>;
  focusComposer: () => void;
  profilesById: ReadonlyMap<string, UserProfile>;
  effectiveViewerId: string | null;
  askingUser: string | null;
}) {
  const [caretOffset, setCaretOffset] = useState(0);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  useEffect(() => {
    setCaretOffset(0);
    setDismissedMentionKey(null);
    setMentionIndex(0);
  }, [roomId, source]);

  const syncCaretFromDom = useCallback(() => {
    const editable = composerRef.current?.querySelector<HTMLElement>(
      "[data-slot=chat-composer-input]",
    );
    setCaretOffset(richComposerCaretOffset(editable ?? null, draft.length));
  }, [composerRef, draft.length]);

  useEffect(() => {
    const onSelectionChange = () => {
      const editable = composerRef.current?.querySelector<HTMLElement>(
        "[data-slot=chat-composer-input]",
      );
      if (!editable || document.activeElement !== editable) return;
      setCaretOffset(richComposerCaretOffset(editable, draft.length));
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [composerRef, draft.length]);

  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (!room) return [];
    const options: MentionOption[] = [];
    const roomAgents = room.participants.filter((p) => p.kind === "agent");
    if (roomAgents.length > 1) {
      options.push({
        handle: "all",
        label: "All agents",
        kind: "all",
        subtitle: `Ask all ${roomAgents.length} agents to reply`,
      });
    }
    for (const p of room.participants) {
      if (p.kind === "user") {
        const profile = profilesById.get(p.id.toLowerCase());
        const resolved = resolveUserDisplay(p.id, p.label, profile);
        const handle = resolved.username || p.id;
        options.push({
          handle,
          label: resolved.displayName,
          kind: "user",
          userId: p.id,
          ...(resolved.avatar ? { avatar: resolved.avatar } : {}),
          subtitle: `${resolved.displayName} · User`,
        });
        continue;
      }
      const handle = participantMentionHandle(p, room.participants);
      const label = p.label || p.id;
      options.push({
        handle,
        label,
        kind: p.kind,
        ...(label.toLowerCase() !== handle.toLowerCase() ? { subtitle: label } : {}),
      });
    }
    return options;
  }, [room, profilesById]);

  const mentionTargets = useMemo<ChatMentionTarget[]>(() => {
    if (!room) return [];
    const targets: ChatMentionTarget[] = [];
    const seenIds = new Set<string>();
    const viewerProfile = effectiveViewerId
      ? profilesById.get(effectiveViewerId.trim().toLowerCase())
      : undefined;
    const selfKeys = new Set(
      [effectiveViewerId, askingUser, viewerProfile?.username, viewerProfile?.display_name]
        .map((v) => v?.trim().toLowerCase() ?? "")
        .filter((v) => v && v !== "local"),
    );

    const roomAgentsList = room.participants.filter((p) => p.kind === "agent");
    if (roomAgentsList.length > 1 || room.participants.length > 1) {
      targets.push({
        handle: "all",
        id: "all",
        label: roomAgentsList.length > 1 ? "All agents" : "Everyone",
        kind: "all",
        highlight: true,
      });
    }
    for (const p of room.participants) {
      const idLower = p.id.toLowerCase();
      if (p.kind === "user") {
        const profile = profilesById.get(idLower);
        const resolved = resolveUserDisplay(p.id, p.label, profile);
        const preferredHandle = resolved.username || p.id;
        const isSelf =
          selfKeys.has(idLower) ||
          (resolved.username ? selfKeys.has(resolved.username.toLowerCase()) : false) ||
          selfKeys.has(resolved.displayName.toLowerCase());
        seenIds.add(`user:${idLower}`);
        if (resolved.username) seenIds.add(`user:${resolved.username.toLowerCase()}`);
        targets.push({
          handle: preferredHandle,
          id: p.id,
          label: resolved.displayName,
          kind: "user",
          ...(isSelf ? { highlight: true } : {}),
        });
        continue;
      }
      seenIds.add(`${p.kind}:${idLower}`);
      targets.push({
        handle: participantMentionHandle(p, room.participants),
        id: p.id,
        label: p.label || p.id,
        kind: p.kind,
        ...(p.source ? { source: p.source } : {}),
      });
    }
    // Also recognize pings aimed at the current viewer (by custom username, petname, or askingUser)
    // even when they are viewing as an admin outside the room's explicit participant list.
    if (viewerProfile?.username) {
      const lower = viewerProfile.username.toLowerCase();
      if (!seenIds.has(`user:${lower}`)) {
        seenIds.add(`user:${lower}`);
        targets.push({
          handle: viewerProfile.username,
          id: viewerProfile.id,
          label: viewerProfile.display_name || viewerProfile.username,
          kind: "user",
          highlight: true,
        });
      }
    }
    for (const selfRaw of [effectiveViewerId, askingUser]) {
      const trimmed = selfRaw?.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      if (lower === "local" || seenIds.has(`user:${lower}`)) continue;
      seenIds.add(`user:${lower}`);
      targets.push({
        handle: viewerProfile?.username || trimmed,
        id: trimmed,
        label: viewerProfile?.display_name || trimmed,
        kind: "user",
        highlight: true,
      });
    }
    return targets;
  }, [room, effectiveViewerId, askingUser, profilesById]);

  const { mentions: markdownMentions, insertMentionHandle } = useMessageMentions({
    targets: mentionTargets,
    setDraft,
    onInsert: (next) => {
      setCaretOffset(next.length);
      focusComposer();
    },
  });

  const highlightedMentionHandles = useMemo(() => {
    const handles: string[] = [];
    for (const target of markdownMentions) {
      if (!target.highlight) continue;
      handles.push(target.handle, target.id);
      if (target.label && target.label !== target.id && !target.label.includes(" ")) {
        handles.push(target.label);
      }
    }
    return handles;
  }, [markdownMentions]);

  const rawActiveMention = useMemo(
    () => detectCustomChatAtMention(draft, caretOffset),
    [draft, caretOffset],
  );
  const activeMentionKey = rawActiveMention
    ? `${rawActiveMention.start}:${rawActiveMention.query}`
    : null;
  const activeMention =
    rawActiveMention && activeMentionKey !== dismissedMentionKey ? rawActiveMention : null;

  useEffect(() => {
    if (dismissedMentionKey && dismissedMentionKey !== activeMentionKey) {
      setDismissedMentionKey(null);
    }
  }, [activeMentionKey, dismissedMentionKey]);

  const filteredMentions = useMemo(() => {
    if (!activeMention) return [];
    const q = activeMention.query.toLowerCase();
    return mentionOptions.filter(
      (opt) => !q || opt.handle.toLowerCase().includes(q) || opt.label.toLowerCase().includes(q),
    );
  }, [activeMention, mentionOptions]);

  useEffect(() => {
    setMentionIndex(0);
  }, [activeMention?.query]);

  const applyMention = useCallback(
    (option: MentionOption) => {
      if (!activeMention) return;
      const prefix = draft.slice(0, activeMention.start);
      const suffix = draft.slice(activeMention.end);
      const insertion = `@${option.handle} `;
      const nextDraft = `${prefix}${insertion}${suffix.startsWith(" ") ? suffix.slice(1) : suffix}`;
      setDraft(nextDraft);
      setCaretOffset(prefix.length + insertion.length);
      setDismissedMentionKey(null);
      focusComposer();
    },
    [activeMention, draft, setDraft, focusComposer],
  );

  const dismissActiveMention = useCallback(() => {
    if (activeMentionKey) setDismissedMentionKey(activeMentionKey);
  }, [activeMentionKey]);

  return {
    caretOffset,
    setCaretOffset,
    syncCaretFromDom,
    mentionIndex,
    setMentionIndex,
    filteredMentions,
    applyMention,
    dismissActiveMention,
    markdownMentions,
    insertMentionHandle,
    highlightedMentionHandles,
  };
}
