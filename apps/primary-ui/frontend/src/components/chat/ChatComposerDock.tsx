import { useRef, useState, type RefObject } from "react";
import { ArrowUpRight, Bot, ImagePlay } from "lucide-react";
import {
  Button,
  ChatComposer,
  ChatQueue,
  ChatQueuedMessage,
  ChatWaitingStatus,
} from "@design-system/ui";

import {
  queuedTurns,
  type Agent,
  type AgentPeek,
  type AgentTurn,
  type ConversationRef,
} from "../../lib/app-chat";
import { formatAwait } from "../../lib/app-chat-awaits";
import type { DraftImage } from "../../lib/app-chat-composer";
import { gifMarkdown, type GifItem } from "../../lib/chat-gifs";
import {
  areGifsEnabledFor,
  useGifPreferences,
  type GifSendBehavior,
} from "../../lib/gif-preferences";
import { AppChatAttachments } from "../AppChatTranscript";
import { ChatMicrophone } from "../ChatMicrophone";
import { GifPickerPopover } from "../GifPickerPanel";
import { renderTurnsContext } from "../../lib/voice-realtime";
import { RichComposerInput } from "../RichComposerInput";
import { PendingAdiReport } from "./PendingAdiReport";
import { PendingMcpAuth } from "./PendingMcpAuth";

export interface ChatComposerDockProps {
  composerRef: RefObject<HTMLDivElement | null>;
  selectionKey: string;
  active: ConversationRef | null;
  activeSource: string | undefined;
  selected: Agent | undefined;
  snapshot: AgentPeek | undefined;
  running: boolean;
  disabledReason: string;
  draft: string;
  onDraftChange: (value: string) => void;
  onAppendDraft: (text: string) => void;
  images: DraftImage[];
  onAddImages: (files: File[]) => void;
  onRemoveImage: (id: string) => void;
  imageError: string;
  onSend: (message: string, mode?: "regular" | "asap") => Promise<void>;
  /** Sends a reply from a live voice call, which is not what is in the composer. */
  onVoiceCommit: (text: string) => Promise<void>;
  onOpenConversation: (conversation: ConversationRef) => void;
  onCancelWaiting: (id: string) => void;
  cancellingWaits: string[];
  onCancelQueued: (turn: AgentTurn, position: number) => void;
  isCancellingQueued: (turn: AgentTurn) => boolean;
}

export function ChatComposerDock({
  composerRef,
  selectionKey,
  active,
  activeSource,
  selected,
  snapshot,
  running,
  disabledReason,
  draft,
  onDraftChange,
  onAppendDraft,
  images,
  onAddImages,
  onRemoveImage,
  imageError,
  onSend,
  onVoiceCommit,
  onOpenConversation,
  onCancelWaiting,
  cancellingWaits,
  onCancelQueued,
  isCancellingQueued,
}: ChatComposerDockProps) {
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [gifPickerOpen, setGifPickerOpen] = useState(false);
  const gifTriggerRef = useRef<HTMLButtonElement>(null);
  const [gifPrefs] = useGifPreferences();
  const gifsEnabled = areGifsEnabledFor(gifPrefs, "agent");
  const queued = snapshot ? queuedTurns(snapshot) : [];

  function handleSelectGif(gif: GifItem, mode: GifSendBehavior) {
    const markdown = gifMarkdown(gif);
    if (mode === "send" && !disabledReason && !voiceBusy) {
      void onVoiceCommit(markdown).catch(() => {});
      return;
    }
    onAppendDraft(markdown);
  }

  return (
    <div
      ref={composerRef}
      className="mx-auto w-full max-w-4xl shrink-0 px-3 pb-3 pt-2 sm:px-4 sm:pb-4"
    >
      {(snapshot?.awaits ?? [])
        .filter((item) => Boolean(item.mcpAuth))
        .map((item) => (
          <PendingMcpAuth
            key={item.id}
            item={item}
            source={activeSource}
            cancelling={cancellingWaits.includes(item.id)}
            onCancel={() => onCancelWaiting(item.id)}
          />
        ))}
      {active &&
        (snapshot?.awaits ?? [])
          .filter((item) => Boolean(item.adiReport))
          .map((item) => (
            <PendingAdiReport
              key={item.id}
              item={item}
              agent={active.agent}
              runId={active.runId}
              source={activeSource}
            />
          ))}
      <ChatWaitingStatus
        className="mb-2"
        items={(snapshot?.awaits ?? [])
          .filter((item) => !item.mcpAuth && !item.adiReport)
          .map((item) => {
            const formatted = formatAwait(item, activeSource);
            const { target } = formatted;
            return {
              id: formatted.id,
              label: formatted.label,
              summaryLabel: formatted.summaryLabel,
              detail: formatted.detail,
              meta: formatted.meta,
              ...(target
                ? {
                    action: (
                      <button
                        type="button"
                        data-slot="chat-waiting-target"
                        className="bg-muted/60 hover:bg-muted text-foreground focus-visible:ring-ring/50 inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-mono text-[11px] transition-colors outline-none focus-visible:ring-2"
                        onClick={() => onOpenConversation(target)}
                      >
                        <Bot aria-hidden="true" className="size-3 shrink-0" />
                        <span>{target.agent}</span>
                        <span className="text-muted-foreground">{target.runId}</span>
                        <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
                      </button>
                    ),
                  }
                : {}),
            };
          })}
        onCancel={onCancelWaiting}
        cancellingIds={cancellingWaits}
      />
      {/* Only a server that batches its queue is said to: an older one still asks one message per turn. */}
      <ChatQueue
        count={queued.length}
        caption={snapshot?.caps.batches === true ? undefined : null}
        className="mb-2 max-h-52 overflow-y-auto"
      >
        {queued.map((turn, position) => (
          <ChatQueuedMessage
            key={`${selectionKey}:${turn.seq}`}
            data-queued="true"
            text={turn.text}
            label={turn.mode === "asap" ? "Queued · ASAP" : "Queued"}
            onCancel={() => onCancelQueued(turn, position)}
            cancelling={isCancellingQueued(turn)}
          >
            <AppChatAttachments turn={turn} source={activeSource} />
          </ChatQueuedMessage>
        ))}
      </ChatQueue>
      {imageError && (
        <p role="alert" className="text-destructive mb-2 text-xs">
          {imageError}
        </p>
      )}
      <div className="relative">
        {gifsEnabled && (
          <GifPickerPopover
            open={gifPickerOpen}
            onClose={() => setGifPickerOpen(false)}
            onSelectGif={handleSelectGif}
            triggerRef={gifTriggerRef}
            source={activeSource}
          />
        )}
        <ChatComposer
          key={selectionKey}
          value={draft}
          onValueChange={onDraftChange}
          onSend={onSend}
          attachments={images}
          attachmentsBusy={images.some((image) => image.status === "uploading")}
          onFilesSelect={onAddImages}
          onAttachmentRemove={onRemoveImage}
          disabled={Boolean(disabledReason) || voiceBusy}
          disabledReason={
            voiceBusy
              ? "Finish dictation before sending your message."
              : disabledReason || "The chat is unavailable."
          }
          placeholder={
            !active
              ? selected
                ? `Start a new thread with ${selected.displayName ?? selected.name}…`
                : "Start a new thread…"
              : running
                ? "Send a follow-up…"
                : "Write a message…"
          }
          sendLabel={!active ? "Start thread" : running ? "Queue message" : "Send message"}
          renderInput={(inputProps) => <RichComposerInput {...inputProps} />}
        >
          {gifsEnabled && (
            <Button
              ref={gifTriggerRef}
              type="button"
              variant={gifPickerOpen ? "secondary" : "ghost"}
              size="icon"
              className="size-7 shrink-0"
              aria-label="GIFs"
              title="GIFs"
              aria-expanded={gifPickerOpen}
              aria-haspopup="dialog"
              data-slot="agent-chat-gif-trigger"
              disabled={Boolean(disabledReason) || voiceBusy}
              disabledReason={
                voiceBusy
                  ? "Finish dictation before picking a GIF."
                  : disabledReason || "The chat is unavailable."
              }
              onClick={() => setGifPickerOpen((open) => !open)}
            >
              <ImagePlay aria-hidden="true" strokeWidth={1.5} className="size-4" />
            </Button>
          )}
          <ChatMicrophone
            key={selectionKey}
            onText={onAppendDraft}
            chat={{
              agent: active?.agent ?? selected?.displayName ?? selected?.name,
              context: () => renderTurnsContext(snapshot?.turns),
              onCommit: onVoiceCommit,
            }}
            disabledReason={disabledReason}
            onBusyChange={setVoiceBusy}
          />
        </ChatComposer>
      </div>
    </div>
  );
}
