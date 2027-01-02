import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { AppWindow, Bot, ImagePlay, Pencil, Reply, Smile, User, Users, X } from "lucide-react";

import { Button, ChatComposer, cn } from "@design-system/ui";

import { ChatMicrophone } from "../ChatMicrophone";
import { MessengerMediaPicker, type MessengerMediaPickerTab } from "../MessengerMediaPicker";
import { RichComposerInput } from "../RichComposerInput";
import { UserAvatar } from "../UserAvatar";
import { gifMarkdown, type GifItem } from "../../lib/chat-gifs";
import { useCustomChatComposer } from "../../lib/custom-chat-composer";
import {
  formatAttachmentsPreview,
  isOwnCustomChatMessage,
  roomReplyRuleHint,
  type CustomChatMessage,
  type CustomChatParticipant,
} from "../../lib/custom-chats";
import type { GifSendBehavior } from "../../lib/gif-preferences";
import { replyPreviewText, senderAccent, senderAccentKey } from "../../lib/messenger-format";
import {
  formatMessengerPreview,
  parseStickerMessage,
  stickerToken,
  type MessengerSticker,
} from "../../lib/messenger-stickers";
import type { UserProfile } from "../../lib/user-profiles";
import { renderRoomMessagesContext } from "../../lib/voice-realtime";
import { useCustomChatMentionAutocomplete } from "./useCustomChatMentions";

export interface CustomChatComposerDockProps {
  roomId: string;
  source?: string;
  participants: readonly CustomChatParticipant[];
  profilesById: ReadonlyMap<string, UserProfile>;
  roomDisplayTitle: string;
  roomMessagesRef: RefObject<readonly CustomChatMessage[]>;
  composerRef: RefObject<HTMLDivElement | null>;
  voiceBusy: boolean;
  onVoiceBusyChange: (busy: boolean) => void;
  gifsEnabled: boolean;
  onFocusComposer: () => void;
  onStartEditMessage: (msg: CustomChatMessage) => void;
  onSnippetSend: (message: string) => Promise<void> | void;
  effectiveViewerId: string | null;
  viewerSiblings?: readonly string[];
  askingUser: string | null;
}

export const CustomChatComposerDock = memo(function CustomChatComposerDock({
  roomId,
  source,
  participants,
  profilesById,
  roomDisplayTitle,
  roomMessagesRef,
  composerRef,
  voiceBusy,
  onVoiceBusyChange,
  gifsEnabled,
  onFocusComposer,
  onStartEditMessage,
  onSnippetSend,
  effectiveViewerId,
  viewerSiblings,
  askingUser,
}: CustomChatComposerDockProps) {
  const composer = useCustomChatComposer(roomId, source);
  const {
    draft,
    setDraft,
    attachments,
    attachmentError,
    addFiles,
    removeAttachment,
    replyingTo,
    setReplyingTo,
    editingMessage,
    cancelEditing,
    appContext,
    setAppContext,
    error: sendError,
    savingEdit,
    enqueueFromComposer,
    send,
    sendSticker,
  } = composer;

  const [mediaPickerOpen, setMediaPickerOpen] = useState(false);
  const [mediaPickerTab, setMediaPickerTab] = useState<MessengerMediaPickerTab>("emoji");
  const mediaPickerTriggerRef = useRef<HTMLButtonElement>(null);
  const gifPickerTriggerRef = useRef<HTMLButtonElement>(null);
  const openRoomRef = useRef(roomId);
  openRoomRef.current = roomId;
  const editingMessageRef = useRef(editingMessage);
  editingMessageRef.current = editingMessage;

  useEffect(() => {
    setMediaPickerOpen(false);
  }, [roomId, source]);

  const mentions = useCustomChatMentionAutocomplete({
    roomId,
    source,
    participants,
    draft,
    setDraft,
    composerRef,
    focusComposer: onFocusComposer,
    profilesById,
  });

  const roomAgents = useMemo(() => participants.filter((p) => p.kind === "agent"), [participants]);

  // Only block the composer while dictating or saving an edit; normal outgoing sends run in a
  // background FIFO queue so consecutive messages are never blocked.
  const composerDisabledReason = voiceBusy
    ? "Finish dictation before sending your message."
    : savingEdit
      ? "Saving edit."
      : "";

  const handleComposerSend = useCallback(
    (message: string) => {
      if (editingMessageRef.current) {
        return send(message, { fromComposer: true });
      }
      enqueueFromComposer(message);
    },
    [enqueueFromComposer, send],
  );

  const handleAppendDraftText = useCallback(
    (text: string) => {
      setDraft((current) => {
        const next = [current.trimEnd(), text.trim()].filter(Boolean).join(" ");
        if (openRoomRef.current === roomId) mentions.setCaretOffset(next.length);
        return next;
      });
    },
    [mentions, roomId, setDraft],
  );

  const handleInsertEmoji = useCallback(
    (emoji: string) => {
      const posSnapshot = mentions.snapshotCaret();
      setDraft((current) => {
        const pos = Math.max(0, Math.min(posSnapshot, current.length));
        const next = `${current.slice(0, pos)}${emoji}${current.slice(pos)}`;
        if (openRoomRef.current === roomId) mentions.setCaretOffset(pos + emoji.length);
        return next;
      });
    },
    [mentions, roomId, setDraft],
  );

  const handleSelectSticker = useCallback(
    (sticker: MessengerSticker) => {
      void sendSticker(stickerToken(sticker.id)).catch(() => {});
    },
    [sendSticker],
  );

  const handleSelectGif = useCallback(
    (gif: GifItem, mode: GifSendBehavior) => {
      const markdown = gifMarkdown(gif);
      if (mode === "send" && !editingMessageRef.current) {
        void sendSticker(markdown).catch(() => {});
        return;
      }
      const posSnapshot = mentions.snapshotCaret();
      setDraft((current) => {
        const pos = Math.max(0, Math.min(posSnapshot, current.length));
        const needsLeadSpace = pos > 0 && !/\s$/.test(current.slice(0, pos));
        const snippet = `${needsLeadSpace ? " " : ""}${markdown}`;
        const next = `${current.slice(0, pos)}${snippet}${current.slice(pos)}`;
        if (openRoomRef.current === roomId) mentions.setCaretOffset(pos + snippet.length);
        return next;
      });
    },
    [mentions, roomId, sendSticker, setDraft],
  );

  const handleValueChange = useCallback(
    (next: string) => {
      setDraft(next);
      mentions.syncFromValue(next);
    },
    [mentions, setDraft],
  );

  const replyHint = useMemo(() => roomReplyRuleHint(participants), [participants]);

  return (
    <>
      {/* MCP App model context chip (matches Interface.tsx) */}
      {appContext && (
        <div className="mx-auto flex w-full max-w-4xl items-center gap-2 px-3 pt-2 sm:px-4">
          <div className="bg-muted/60 border-border inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs">
            <AppWindow className="text-muted-foreground size-3 shrink-0" aria-hidden="true" />
            <span className="font-medium">{appContext.toolName}</span>
            <span className="text-muted-foreground truncate">{appContext.text}</span>
            <button
              type="button"
              aria-label="Clear MCP App context"
              onClick={() => setAppContext(null)}
              className="text-muted-foreground hover:text-foreground ml-1 rounded-full p-0.5"
            >
              <X className="size-3" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {/* Shared ChatComposer dock (exact same input + microphone + ADI link chips as everywhere) */}
      <div
        ref={composerRef}
        className="relative mx-auto w-full max-w-4xl shrink-0 px-3 pt-2 pb-3 sm:px-4 sm:pb-4"
      >
        {mentions.filteredMentions.length > 0 && (
          <div
            role="listbox"
            aria-label="Mention participant"
            className="bg-popover text-popover-foreground border-border absolute right-3 bottom-full left-3 z-30 mb-1.5 max-h-48 overflow-y-auto rounded-lg border p-1 shadow-lg sm:right-4 sm:left-4"
          >
            {mentions.filteredMentions.map((option, idx) => (
              <button
                key={`${option.kind}:${option.handle}`}
                type="button"
                role="option"
                aria-selected={idx === mentions.mentionIndex}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                  idx === mentions.mentionIndex
                    ? "bg-accent text-accent-foreground"
                    : "hover:bg-accent/60",
                )}
                onMouseDown={(event) => {
                  event.preventDefault();
                  mentions.applyMention(option);
                }}
              >
                {option.kind === "agent" ? (
                  <Bot aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                ) : option.kind === "user" && option.userId ? (
                  <UserAvatar
                    id={option.userId}
                    label={option.label}
                    avatar={option.avatar}
                    source={source}
                    size="2xs"
                    className="size-4 text-[9px]"
                  />
                ) : option.kind === "user" ? (
                  <User aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                ) : (
                  <Users aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                )}
                <span className="font-medium">@{option.handle}</span>
                {option.subtitle && (
                  <span className="text-muted-foreground truncate text-[11px]">
                    {option.subtitle}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        {editingMessage && (
          <div
            data-slot="messenger-edit-bar"
            className="border-border/70 border-l-primary bg-muted/40 mb-2 flex items-center gap-2 rounded-lg border border-l-[3px] px-2.5 py-1.5 text-xs"
          >
            <Pencil aria-hidden="true" className="text-primary size-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="text-primary truncate text-[11px] font-semibold">Editing message</p>
              <p className="text-muted-foreground truncate text-[11px]">
                {replyPreviewText(
                  editingMessage.text || formatAttachmentsPreview(editingMessage.attachments),
                  120,
                )}
              </p>
            </div>
            <button
              type="button"
              aria-label="Cancel edit"
              title="Cancel edit"
              className="text-muted-foreground hover:text-foreground shrink-0 rounded p-0.5 transition-colors"
              onClick={() => {
                cancelEditing();
                onFocusComposer();
              }}
            >
              <X aria-hidden="true" className="size-3.5" />
            </button>
          </div>
        )}

        {replyingTo &&
          (() => {
            const replyBarAccent = senderAccent(senderAccentKey(replyingTo));
            return (
              <div
                data-slot="messenger-reply-bar"
                className={cn(
                  "mb-2 flex items-center gap-2 rounded-lg border border-l-[3px] px-2.5 py-1.5 text-xs",
                  "border-border/70 bg-muted/40",
                  replyBarAccent.border,
                )}
              >
                <Reply
                  aria-hidden="true"
                  className={cn("size-3.5 shrink-0", replyBarAccent.text)}
                />
                <div className="min-w-0 flex-1">
                  <p className={cn("truncate text-[11px] font-semibold", replyBarAccent.text)}>
                    Replying to {replyingTo.sender_label}
                  </p>
                  <p className="text-muted-foreground truncate text-[11px]">
                    {replyPreviewText(
                      formatMessengerPreview(replyingTo.text) ||
                        formatAttachmentsPreview(replyingTo.attachments),
                      120,
                    )}
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Cancel reply"
                  title="Cancel reply"
                  className="text-muted-foreground hover:text-foreground shrink-0 rounded p-0.5 transition-colors"
                  onClick={() => setReplyingTo(null)}
                >
                  <X aria-hidden="true" className="size-3.5" />
                </button>
              </div>
            );
          })()}

        {!editingMessage && attachmentError && (
          <p role="alert" className="text-destructive mb-2 text-xs">
            {attachmentError}
          </p>
        )}

        {sendError && (
          <p role="alert" className="text-destructive mb-2 text-xs">
            {sendError}
          </p>
        )}

        <div className="relative">
          <MessengerMediaPicker
            open={mediaPickerOpen}
            initialTab={mediaPickerTab}
            gifsEnabled={gifsEnabled}
            onClose={() => setMediaPickerOpen(false)}
            onSelectEmoji={handleInsertEmoji}
            onSelectSticker={handleSelectSticker}
            onSelectGif={handleSelectGif}
            triggerRef={
              mediaPickerTab === "gifs" && gifsEnabled ? gifPickerTriggerRef : mediaPickerTriggerRef
            }
            source={source}
          />
          <ChatComposer
            key={`${source ?? ""}:${roomId}`}
            value={draft}
            onValueChange={handleValueChange}
            onSend={handleComposerSend}
            attachments={editingMessage ? [] : attachments}
            attachmentsBusy={
              !editingMessage && attachments.some((item) => item.status === "uploading")
            }
            onFilesSelect={editingMessage ? undefined : addFiles}
            onAttachmentRemove={editingMessage ? undefined : removeAttachment}
            disabled={Boolean(composerDisabledReason)}
            disabledReason={composerDisabledReason || "The chat is unavailable."}
            placeholder={
              editingMessage
                ? "Edit your message…"
                : roomAgents.length > 1
                  ? "Write a message… use @agent or @all to trigger replies"
                  : `Write a message to ${roomDisplayTitle}…`
            }
            sendLabel={editingMessage ? "Save edit" : "Send message"}
            sendingLabel={editingMessage ? "Saving edit…" : "Sending message…"}
            renderInput={(inputProps) => (
              <RichComposerInput
                {...inputProps}
                source={source}
                onKeyDownIntercept={(event) => {
                  if (mentions.filteredMentions.length === 0) {
                    if (event.key === "Escape" && editingMessage) {
                      event.preventDefault();
                      cancelEditing();
                      return true;
                    }
                    if (event.key === "Escape" && replyingTo) {
                      event.preventDefault();
                      setReplyingTo(null);
                      return true;
                    }
                    if (
                      event.key === "ArrowUp" &&
                      !draft.trim() &&
                      !editingMessage &&
                      !replyingTo
                    ) {
                      const lastOwn = [...(roomMessagesRef.current ?? [])].reverse().find(
                        (msg) =>
                          msg.sender_id !== "system" &&
                          !parseStickerMessage(msg.text) &&
                          isOwnCustomChatMessage(msg, {
                            viewerId: effectiveViewerId,
                            viewerSiblings,
                            source,
                            askingUser,
                          }),
                      );
                      if (lastOwn) {
                        event.preventDefault();
                        onStartEditMessage(lastOwn);
                        return true;
                      }
                    }
                    return false;
                  }
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    mentions.setMentionIndex((i) => (i + 1) % mentions.filteredMentions.length);
                    return true;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    mentions.setMentionIndex(
                      (i) =>
                        (i - 1 + mentions.filteredMentions.length) %
                        mentions.filteredMentions.length,
                    );
                    return true;
                  }
                  if (event.key === "Enter" || event.key === "Tab") {
                    event.preventDefault();
                    const chosen =
                      mentions.filteredMentions[mentions.mentionIndex] ??
                      mentions.filteredMentions[0];
                    if (chosen) mentions.applyMention(chosen);
                    return true;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    mentions.dismissActiveMention();
                    return true;
                  }
                  return false;
                }}
              />
            )}
          >
            <Button
              ref={mediaPickerTriggerRef}
              type="button"
              variant={mediaPickerOpen && mediaPickerTab !== "gifs" ? "secondary" : "ghost"}
              size="icon"
              className="size-7 shrink-0"
              aria-label={gifsEnabled ? "Emoji, stickers, and GIFs" : "Emoji and stickers"}
              title={gifsEnabled ? "Emoji, stickers, and GIFs" : "Emoji and stickers"}
              aria-expanded={mediaPickerOpen && mediaPickerTab !== "gifs"}
              aria-haspopup="dialog"
              data-slot="messenger-media-trigger"
              disabled={savingEdit}
              disabledReason="Saving edit."
              onMouseDown={() => {
                mentions.snapshotCaret();
              }}
              onClick={() => {
                if (mediaPickerOpen && mediaPickerTab !== "gifs") {
                  setMediaPickerOpen(false);
                } else {
                  setMediaPickerTab("emoji");
                  setMediaPickerOpen(true);
                }
              }}
            >
              <Smile aria-hidden="true" className="size-4" />
            </Button>
            {gifsEnabled && (
              <Button
                ref={gifPickerTriggerRef}
                type="button"
                variant={mediaPickerOpen && mediaPickerTab === "gifs" ? "secondary" : "ghost"}
                size="icon"
                className="size-7 shrink-0"
                aria-label="GIFs"
                title="GIFs"
                aria-expanded={mediaPickerOpen && mediaPickerTab === "gifs"}
                aria-haspopup="dialog"
                data-slot="messenger-gif-trigger"
                disabled={savingEdit}
                disabledReason="Saving edit."
                onMouseDown={() => {
                  mentions.snapshotCaret();
                }}
                onClick={() => {
                  if (mediaPickerOpen && mediaPickerTab === "gifs") {
                    setMediaPickerOpen(false);
                  } else {
                    setMediaPickerTab("gifs");
                    setMediaPickerOpen(true);
                  }
                }}
              >
                <ImagePlay aria-hidden="true" strokeWidth={1.5} className="size-4" />
              </Button>
            )}
            <ChatMicrophone
              key={`${source ?? ""}:${roomId}`}
              onText={handleAppendDraftText}
              chat={{
                agent: roomDisplayTitle,
                context: () => renderRoomMessagesContext(roomMessagesRef.current ?? []),
                onCommit: onSnippetSend,
              }}
              disabledReason={savingEdit ? "Saving edit." : ""}
              onBusyChange={onVoiceBusyChange}
            />
          </ChatComposer>
        </div>

        {roomAgents.length > 0 && (
          <p className="text-muted-foreground mt-1.5 px-1 text-[11px]">{replyHint}</p>
        )}
      </div>
    </>
  );
});
