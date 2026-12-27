import { useEffect, useRef, useState, type RefObject } from "react";
import { AppWindow, Bot, ImagePlay, Pencil, Reply, Smile, User, Users, X } from "lucide-react";

import { Button, ChatComposer, cn } from "@design-system/ui";

import { ChatMicrophone } from "../ChatMicrophone";
import { MessengerMediaPicker, type MessengerMediaPickerTab } from "../MessengerMediaPicker";
import { RichComposerInput } from "../RichComposerInput";
import { UserAvatar } from "../UserAvatar";
import { type GifItem } from "../../lib/chat-gifs";
import type { useCustomChatComposer } from "../../lib/custom-chat-composer";
import {
  formatAttachmentsPreview,
  isOwnCustomChatMessage,
  roomReplyRuleHint,
  type CustomChatMessage,
  type CustomChatRoom,
} from "../../lib/custom-chats";
import type { GifSendBehavior } from "../../lib/gif-preferences";
import { replyPreviewText, senderAccent, senderAccentKey } from "../../lib/messenger-format";
import {
  formatMessengerPreview,
  parseStickerMessage,
  type MessengerSticker,
} from "../../lib/messenger-stickers";
import { renderRoomMessagesContext } from "../../lib/voice-realtime";
import type { MentionOption } from "./useCustomChatMentions";

type ComposerState = ReturnType<typeof useCustomChatComposer>;

export function CustomChatComposerDock({
  room,
  source,
  roomDisplayTitle,
  composerRef,
  composer,
  voiceBusy,
  onVoiceBusyChange,
  gifsEnabled,
  filteredMentions,
  mentionIndex,
  onSetMentionIndex,
  onApplyMention,
  onDismissMention,
  onSyncCaretFromDom,
  onFocusComposer,
  onStartEditMessage,
  onAppendDraftText,
  onInsertEmoji,
  onSelectSticker,
  onSelectGif,
  onComposerSend,
  onSnippetSend,
  effectiveViewerId,
  viewerSiblings,
  askingUser,
}: {
  room: CustomChatRoom;
  source?: string;
  roomDisplayTitle: string;
  composerRef: RefObject<HTMLDivElement | null>;
  composer: ComposerState;
  voiceBusy: boolean;
  onVoiceBusyChange: (busy: boolean) => void;
  gifsEnabled: boolean;
  filteredMentions: readonly MentionOption[];
  mentionIndex: number;
  onSetMentionIndex: (updater: (i: number) => number) => void;
  onApplyMention: (option: MentionOption) => void;
  onDismissMention: () => void;
  onSyncCaretFromDom: () => void;
  onFocusComposer: () => void;
  onStartEditMessage: (msg: CustomChatMessage) => void;
  onAppendDraftText: (text: string) => void;
  onInsertEmoji: (emoji: string) => void;
  onSelectSticker: (sticker: MessengerSticker) => void;
  onSelectGif: (gif: GifItem, mode: GifSendBehavior) => void;
  onComposerSend: (message: string) => Promise<void> | void;
  onSnippetSend: (message: string) => Promise<void> | void;
  effectiveViewerId: string | null;
  viewerSiblings?: readonly string[];
  askingUser: string | null;
}) {
  const [mediaPickerOpen, setMediaPickerOpen] = useState(false);
  const [mediaPickerTab, setMediaPickerTab] = useState<MessengerMediaPickerTab>("emoji");
  const mediaPickerTriggerRef = useRef<HTMLButtonElement>(null);
  const gifPickerTriggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setMediaPickerOpen(false);
  }, [room.id, source]);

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
    sending,
  } = composer;

  const roomAgents = room.participants.filter((p) => p.kind === "agent");
  const composerDisabledReason = voiceBusy
    ? "Finish dictation before sending your message."
    : sending
      ? editingMessage
        ? "Saving edit."
        : "Sending message."
      : "";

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
        onKeyUp={onSyncCaretFromDom}
        onClick={onSyncCaretFromDom}
      >
        {filteredMentions.length > 0 && (
          <div
            role="listbox"
            aria-label="Mention participant"
            className="bg-popover text-popover-foreground border-border absolute right-3 bottom-full left-3 z-30 mb-1.5 max-h-48 overflow-y-auto rounded-lg border p-1 shadow-lg sm:right-4 sm:left-4"
          >
            {filteredMentions.map((option, idx) => (
              <button
                key={`${option.kind}:${option.handle}`}
                type="button"
                role="option"
                aria-selected={idx === mentionIndex}
                className={cn(
                  "flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors",
                  idx === mentionIndex ? "bg-accent text-accent-foreground" : "hover:bg-accent/60",
                )}
                onMouseDown={(event) => {
                  event.preventDefault();
                  onApplyMention(option);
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
            onSelectEmoji={onInsertEmoji}
            onSelectSticker={onSelectSticker}
            onSelectGif={onSelectGif}
            triggerRef={
              mediaPickerTab === "gifs" && gifsEnabled ? gifPickerTriggerRef : mediaPickerTriggerRef
            }
            source={source}
          />
          <ChatComposer
            key={`${source ?? ""}:${room.id}`}
            value={draft}
            onValueChange={(next) => {
              setDraft(next);
              window.requestAnimationFrame(onSyncCaretFromDom);
            }}
            onSend={onComposerSend}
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
                onKeyDownIntercept={(event) => {
                  if (filteredMentions.length === 0) {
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
                      const lastOwn = [...room.messages].reverse().find(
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
                    onSetMentionIndex((i) => (i + 1) % filteredMentions.length);
                    return true;
                  }
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    onSetMentionIndex(
                      (i) => (i - 1 + filteredMentions.length) % filteredMentions.length,
                    );
                    return true;
                  }
                  if (event.key === "Enter" || event.key === "Tab") {
                    event.preventDefault();
                    const chosen = filteredMentions[mentionIndex] ?? filteredMentions[0];
                    if (chosen) onApplyMention(chosen);
                    return true;
                  }
                  if (event.key === "Escape") {
                    event.preventDefault();
                    onDismissMention();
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
              disabled={sending}
              disabledReason="Sending message."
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
                disabled={sending}
                disabledReason="Sending message."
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
              key={`${source ?? ""}:${room.id}`}
              onText={onAppendDraftText}
              chat={{
                agent: roomDisplayTitle,
                context: () => renderRoomMessagesContext(room.messages),
                onCommit: onSnippetSend,
              }}
              disabledReason={sending ? "Sending message." : ""}
              onBusyChange={onVoiceBusyChange}
            />
          </ChatComposer>
        </div>

        {roomAgents.length > 0 && (
          <p className="text-muted-foreground mt-1.5 px-1 text-[11px]">
            {roomReplyRuleHint(room.participants)}
          </p>
        )}
      </div>
    </>
  );
}
