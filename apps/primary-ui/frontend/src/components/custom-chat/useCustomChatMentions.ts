import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

import type { ChatMentionTarget } from "../ChatMarkdown";
import { serializeRichComposer } from "../RichComposerInput";
import { useMessageMentions } from "../../lib/custom-chat-composer";
import {
  detectCustomChatAtMention,
  participantMentionHandle,
  type CustomChatParticipant,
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

interface ActiveAtMention {
  start: number;
  end: number;
  query: string;
}

/**
 * Compute the caret's character offset in the serialized plain text of `RichComposerInput`.
 * Fast-paths single text nodes without DOM cloning and falls back to `fallbackLength` when the
 * selection is outside the editor.
 */
export function richComposerCaretOffset(root: HTMLElement | null, fallbackLength: number): number {
  if (!root) return fallbackLength;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return fallbackLength;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.endContainer)) return fallbackLength;
  if (
    root.childNodes.length === 1 &&
    root.firstChild?.nodeType === 3 &&
    range.endContainer === root.firstChild
  ) {
    const raw = (root.firstChild.nodeValue ?? "").slice(0, range.endOffset);
    return raw.includes("\u200B") ? raw.replace(/\u200B/g, "").length : raw.length;
  }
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

function sameMention(a: ActiveAtMention | null, b: ActiveAtMention | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.start === b.start && a.end === b.end && a.query === b.query;
}

/**
 * Read-only mention metadata for rendering messages and inserting a clicked `@mention` into the
 * composer. Depends only on room participants/profiles (never on draft or caret), so typing in the
 * composer never invalidates message rows.
 */
export function useCustomChatRoomMentions({
  participants,
  profilesById,
  effectiveViewerId,
  askingUser,
  setDraft,
  focusComposer,
}: {
  participants: readonly CustomChatParticipant[];
  profilesById: ReadonlyMap<string, UserProfile>;
  effectiveViewerId: string | null;
  askingUser: string | null;
  setDraft: (value: string | ((prev: string) => string)) => void;
  focusComposer: () => void;
}) {
  const mentionTargets = useMemo<ChatMentionTarget[]>(() => {
    if (participants.length === 0) return [];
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

    const roomAgentsList = participants.filter((p) => p.kind === "agent");
    if (roomAgentsList.length > 1 || participants.length > 1) {
      targets.push({
        handle: "all",
        id: "all",
        label: roomAgentsList.length > 1 ? "All agents" : "Everyone",
        kind: "all",
        highlight: true,
      });
    }
    for (const p of participants) {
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
        handle: participantMentionHandle(p, participants),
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
  }, [participants, effectiveViewerId, askingUser, profilesById]);

  const { mentions: markdownMentions, insertMentionHandle } = useMessageMentions({
    targets: mentionTargets,
    setDraft,
    onInsert: () => {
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

  return {
    markdownMentions,
    highlightedMentionHandles,
    insertMentionHandle,
  };
}

/**
 * Interactive `@mention` autocomplete and caret tracking scoped to the composer dock.
 * - Registers `selectionchange` once (never re-subscribing on `draft.length`).
 * - Short-circuits with zero DOM work whenever the draft contains no `@`.
 * - Tracks caret offset in a ref so moving the caret without an active `@` never triggers React
 *   re-renders.
 */
export function useCustomChatMentionAutocomplete({
  roomId,
  source,
  participants,
  draft,
  setDraft,
  composerRef,
  focusComposer,
  profilesById,
}: {
  roomId: string;
  source?: string;
  participants: readonly CustomChatParticipant[];
  draft: string;
  setDraft: (value: string | ((prev: string) => string)) => void;
  composerRef: RefObject<HTMLDivElement | null>;
  focusComposer: () => void;
  profilesById: ReadonlyMap<string, UserProfile>;
}) {
  const [rawActiveMention, setRawActiveMention] = useState<ActiveAtMention | null>(null);
  const [dismissedMentionKey, setDismissedMentionKey] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const caretOffsetRef = useRef(draft.length);

  useEffect(() => {
    caretOffsetRef.current = draftRef.current.length;
    setRawActiveMention(null);
    setDismissedMentionKey(null);
    setMentionIndex(0);
  }, [roomId, source]);

  const readEditable = useCallback(
    () =>
      composerRef.current?.querySelector<HTMLElement>("[data-slot=chat-composer-input]") ?? null,
    [composerRef],
  );

  const updateMentionForText = useCallback(
    (text: string, explicitOffset?: number) => {
      if (!text.includes("@")) {
        setRawActiveMention((prev) => (prev === null ? prev : null));
        return;
      }
      const offset = explicitOffset ?? richComposerCaretOffset(readEditable(), text.length);
      caretOffsetRef.current = offset;
      const next = detectCustomChatAtMention(text, offset);
      setRawActiveMention((prev) => (sameMention(prev, next) ? prev : next));
    },
    [readEditable],
  );

  // Sync mention popup synchronously during input without scheduling a second rAF render.
  const syncFromValue = useCallback(
    (nextDraft: string) => {
      draftRef.current = nextDraft;
      if (!nextDraft.includes("@")) {
        caretOffsetRef.current = nextDraft.length;
        setRawActiveMention((prev) => (prev === null ? prev : null));
        return;
      }
      updateMentionForText(nextDraft);
    },
    [updateMentionForText],
  );

  // Keep mention menu closed if draft was cleared or updated externally (e.g. after send).
  useEffect(() => {
    if (!draft.includes("@")) {
      caretOffsetRef.current = draft.length;
      setRawActiveMention((prev) => (prev === null ? prev : null));
      setDismissedMentionKey(null);
    }
  }, [draft]);

  // Listen for caret moves (arrow keys, mouse clicks) once per mount; skip all DOM work unless
  // the current draft contains `@`.
  useEffect(() => {
    const onSelectionChange = () => {
      const currentDraft = draftRef.current;
      if (!currentDraft.includes("@")) return;
      const editable = composerRef.current?.querySelector<HTMLElement>(
        "[data-slot=chat-composer-input]",
      );
      if (!editable || document.activeElement !== editable) return;
      const offset = richComposerCaretOffset(editable, currentDraft.length);
      caretOffsetRef.current = offset;
      const next = detectCustomChatAtMention(currentDraft, offset);
      setRawActiveMention((prev) => (sameMention(prev, next) ? prev : next));
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [composerRef]);

  /** Capture current caret position on demand (e.g. before opening the emoji/GIF picker). */
  const snapshotCaret = useCallback((): number => {
    const currentDraft = draftRef.current;
    const editable = readEditable();
    if (editable && document.activeElement === editable) {
      const offset = richComposerCaretOffset(editable, currentDraft.length);
      caretOffsetRef.current = offset;
      return offset;
    }
    return Math.max(0, Math.min(caretOffsetRef.current, currentDraft.length));
  }, [readEditable]);

  const setCaretOffset = useCallback((offset: number) => {
    caretOffsetRef.current = offset;
  }, []);

  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (participants.length === 0) return [];
    const options: MentionOption[] = [];
    const roomAgents = participants.filter((p) => p.kind === "agent");
    if (roomAgents.length > 1) {
      options.push({
        handle: "all",
        label: "All agents",
        kind: "all",
        subtitle: `Ask all ${roomAgents.length} agents to reply`,
      });
    }
    for (const p of participants) {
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
      const handle = participantMentionHandle(p, participants);
      const label = p.label || p.id;
      options.push({
        handle,
        label,
        kind: p.kind,
        ...(label.toLowerCase() !== handle.toLowerCase() ? { subtitle: label } : {}),
      });
    }
    return options;
  }, [participants, profilesById]);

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
      const currentDraft = draftRef.current;
      const prefix = currentDraft.slice(0, activeMention.start);
      const suffix = currentDraft.slice(activeMention.end);
      const insertion = `@${option.handle} `;
      const nextDraft = `${prefix}${insertion}${suffix.startsWith(" ") ? suffix.slice(1) : suffix}`;
      setDraft(nextDraft);
      caretOffsetRef.current = prefix.length + insertion.length;
      setRawActiveMention(null);
      setDismissedMentionKey(null);
      focusComposer();
    },
    [activeMention, setDraft, focusComposer],
  );

  const dismissActiveMention = useCallback(() => {
    if (activeMentionKey) setDismissedMentionKey(activeMentionKey);
  }, [activeMentionKey]);

  return {
    mentionIndex,
    setMentionIndex,
    filteredMentions,
    applyMention,
    dismissActiveMention,
    syncFromValue,
    snapshotCaret,
    setCaretOffset,
  };
}
