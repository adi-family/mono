import { memo } from "react";
import { Link } from "react-router-dom";
import {
  AlertCircle,
  ArrowUpRight,
  AtSign,
  Bot,
  Check,
  Clock,
  Copy,
  Link2,
  LoaderCircle,
  Pencil,
  Reply,
  RotateCw,
  SmilePlus,
  X,
} from "lucide-react";

import { cn } from "@design-system/ui";

import { AgentAvatar } from "../AgentAvatar";
import { ChatGifPlayer } from "../ChatGifPlayer";
import { ChatMarkdown, resolveMarkdownImageSrc, type ChatMentionTarget } from "../ChatMarkdown";
import { MessageReactionPicker } from "../MessageReactionPicker";
import { MessengerAttachments } from "../MessengerAttachments";
import { MessengerStickerView } from "../MessengerMediaPicker";
import { UserAvatar } from "../UserAvatar";
import { copyAdiRef } from "../../lib/adi-refs";
import type { Agent } from "../../lib/app-chat";
import { conversationHref } from "../../lib/app-chat-transcript";
import { parseStandaloneGifMessage } from "../../lib/chat-gifs";
import { copyText } from "../../lib/copy-text";
import type { PendingCustomChatMessageStatus } from "../../lib/custom-chat-composer";
import type { McpAppModelContext } from "../../lib/mcp-apps";
import {
  agentRunningKey,
  isOwnCustomChatMessage,
  participantMentionHandle,
  type CustomChatMessage,
  type CustomChatParticipant,
} from "../../lib/custom-chats";
import {
  formatAgentReactorLabel,
  hasAgentReactor,
  isAgentReactorId,
  parseAgentReactorId,
} from "../../lib/message-reactions";
import {
  formatDayDivider,
  formatFullTimestamp,
  formatMessageClock,
  replyPreviewText,
  sameCalendarDay,
  senderAccent,
  senderAccentKey,
  shouldGroupWithPrevious,
  shouldHighlightMessageRow,
} from "../../lib/messenger-format";
import {
  formatMessengerPreview,
  isEmojiOnlyMessage,
  parseStickerMessage,
} from "../../lib/messenger-stickers";
import { resolveUserDisplay, type UserProfile } from "../../lib/user-profiles";

export interface CustomChatMessageRowProps {
  msg: CustomChatMessage;
  prevMsg: CustomChatMessage | undefined;
  index: number;
  participants: readonly CustomChatParticipant[];
  source?: string;
  roomUrl: string;
  roomDisplayTitle: string;
  isDirectUserChat: boolean;
  effectiveViewerId: string | null;
  viewerSiblings?: readonly string[];
  askingUser: string | null;
  agentsByKey: ReadonlyMap<string, Agent>;
  profilesById: ReadonlyMap<string, UserProfile>;
  localAvatarFallback?: string;
  markdownMentions: readonly ChatMentionTarget[];
  highlightedMentionHandles: readonly string[];
  isEditing: boolean;
  isHighlighted: boolean;
  isReacting: boolean;
  copiedAction: "copy" | "link" | "ref" | null;
  autoEmbedGifUrls: boolean;
  deliveryStatus?: PendingCustomChatMessageStatus;
  deliveryError?: string;
  onRetryPending?: (clientId: string) => void;
  onDismissPending?: (clientId: string) => void;
  onSetReactingMessageId: (updater: (cur: string | null) => string | null) => void;
  onToggleReaction: (messageId: string, emoji: string) => void;
  onStartReplyTo: (msg: CustomChatMessage) => void;
  onStartEditMessage: (msg: CustomChatMessage) => void;
  onScrollToMessage: (id: string) => void;
  onInsertMentionHandle: (handle: string) => void;
  onFlashCopied: (key: string) => void;
  onSnippetSend: (message: string) => Promise<void> | void;
  onUpdateModelContext: (ctx: McpAppModelContext | null) => void;
}

export const CustomChatMessageRow = memo(function CustomChatMessageRow({
  msg,
  prevMsg,
  index,
  participants,
  source,
  roomUrl,
  roomDisplayTitle,
  isDirectUserChat,
  effectiveViewerId,
  viewerSiblings,
  askingUser,
  agentsByKey,
  profilesById,
  localAvatarFallback,
  markdownMentions,
  highlightedMentionHandles,
  isEditing,
  isHighlighted,
  isReacting,
  copiedAction,
  autoEmbedGifUrls,
  deliveryStatus,
  deliveryError,
  onRetryPending,
  onDismissPending,
  onSetReactingMessageId,
  onToggleReaction,
  onStartReplyTo,
  onStartEditMessage,
  onScrollToMessage,
  onInsertMentionHandle,
  onFlashCopied,
  onSnippetSend,
  onUpdateModelContext,
}: CustomChatMessageRowProps) {
  const showDayDivider =
    msg.at > 0 && (!prevMsg || prevMsg.at <= 0 || !sameCalendarDay(prevMsg.at, msg.at));

  const dayDivider = showDayDivider ? (
    <div
      key={`day-${msg.id}`}
      role="separator"
      className="my-3 flex items-center justify-center first:mt-0 select-none"
    >
      <span className="bg-muted/80 text-muted-foreground rounded-full px-3 py-0.5 text-[11px] font-medium">
        {formatDayDivider(msg.at)}
      </span>
    </div>
  ) : null;

  if (msg.sender_id === "system") {
    return (
      <div>
        {dayDivider}
        <div
          id={msg.id}
          role="note"
          className="text-muted-foreground my-2 flex items-center justify-center gap-1.5 px-4 text-center text-xs"
        >
          <AlertCircle aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
          <span>{msg.text}</span>
        </div>
      </div>
    );
  }

  const isPending = deliveryStatus !== undefined;
  const isInFlight = deliveryStatus === "queued" || deliveryStatus === "sending";
  const isFailed = deliveryStatus === "failed";

  const grouped = !showDayDivider && shouldGroupWithPrevious(prevMsg, msg);
  const isAgent = msg.sender_kind === "agent";
  const isOwnUser =
    isPending ||
    isOwnCustomChatMessage(msg, {
      viewerId: effectiveViewerId,
      viewerSiblings,
      source,
      askingUser,
    });
  const msgHandle = agentRunningKey(msg.sender_id, msg.sender_source);
  const effectiveAgentSource = msg.sender_source ?? source;
  const agentMeta = isAgent
    ? agentsByKey.get(agentRunningKey(msg.sender_id, effectiveAgentSource))
    : undefined;
  const participantMatch = participants.find(
    (p) =>
      p.kind === msg.sender_kind &&
      p.id.toLowerCase() === msg.sender_id.toLowerCase() &&
      (p.source ?? "") === (msg.sender_source ?? ""),
  );
  const senderProfile = !isAgent ? profilesById.get(msg.sender_id.toLowerCase()) : undefined;
  const resolvedSender = !isAgent
    ? resolveUserDisplay(
        msg.sender_id,
        msg.sender_label || (isOwnUser ? "You" : msg.sender_id),
        senderProfile,
      )
    : undefined;
  const replyHandle =
    !isAgent && resolvedSender?.username
      ? resolvedSender.username
      : participantMatch
        ? participantMentionHandle(participantMatch, participants)
        : msgHandle;
  const traceHref =
    isAgent && msg.run_id
      ? conversationHref({
          agent: msg.sender_id,
          runId: msg.run_id,
          ...(effectiveAgentSource ? { source: effectiveAgentSource } : {}),
        })
      : null;
  const msgLink = `${roomUrl}#${msg.id}`;
  const highlighted = isHighlighted || isEditing;
  const affectsMe = shouldHighlightMessageRow({
    isOwnUser,
    isDirectUserChat,
    text: msg.text,
    mentionHandles: highlightedMentionHandles,
  });
  const accent = senderAccent(senderAccentKey(msg));
  const replySenderLabel = msg.reply_to
    ? msg.reply_to.sender_kind === "user"
      ? resolveUserDisplay(
          msg.reply_to.sender_id,
          msg.reply_to.sender_label,
          profilesById.get(msg.reply_to.sender_id.toLowerCase()),
        ).displayName
      : msg.reply_to.sender_label
    : "";
  const displayLabel = resolvedSender
    ? resolvedSender.displayName
    : msg.sender_label || (isOwnUser ? "You" : msg.sender_id);
  const clock = msg.at > 0 ? formatMessageClock(msg.at) : "";
  const fullTime = msg.at > 0 ? formatFullTimestamp(msg.at) : "";
  const hasText = Boolean(msg.text.trim());
  const hasAttachments = Boolean(msg.attachments?.length);
  const sticker = !hasAttachments ? parseStickerMessage(msg.text) : null;
  const standaloneGif =
    !sticker && !hasAttachments
      ? parseStandaloneGifMessage(msg.text, { autoEmbedUrls: autoEmbedGifUrls })
      : null;
  const emojiOnly = !sticker && !standaloneGif && !hasAttachments && isEmojiOnlyMessage(msg.text);

  return (
    <div>
      {dayDivider}
      <article
        id={msg.id}
        data-slot="messenger-message"
        data-grouped={grouped ? "true" : "false"}
        data-own={isOwnUser ? "true" : "false"}
        data-editing={isEditing ? "true" : undefined}
        data-delivery-status={deliveryStatus}
        data-affects-me={affectsMe ? "true" : undefined}
        onDoubleClick={(event) => {
          if (isPending) return;
          if (window.getSelection()?.toString()) return;
          if (
            (event.target as HTMLElement | null)?.closest(
              "a, button, pre, code, input, textarea, img",
            )
          ) {
            return;
          }
          onStartReplyTo(msg);
        }}
        className={cn(
          "group/msg relative flex items-start gap-3 rounded-lg px-2.5 transition-colors sm:px-3.5",
          affectsMe
            ? "bg-amber-500/[0.04] hover:bg-amber-500/[0.07] shadow-[inset_2px_0_0_0_rgb(245_158_11/0.45)]"
            : "hover:bg-foreground/[0.035]",
          grouped ? "py-[3px]" : "mt-2.5 pt-1.5 pb-[3px] first:mt-0",
          highlighted && "bg-primary/10 ring-1 ring-primary/40",
        )}
      >
        {/* 36px left avatar / hover-timestamp gutter */}
        <div className="flex w-9 shrink-0 justify-center pt-0.5">
          {!grouped ? (
            isAgent ? (
              agentMeta ? (
                <AgentAvatar avatar={agentMeta.avatar} source={agentMeta.source} size="sm" />
              ) : (
                <span
                  className={cn(
                    "flex size-9 items-center justify-center rounded-full",
                    accent.avatarBg,
                    accent.text,
                  )}
                >
                  <Bot aria-hidden="true" className="size-4.5" />
                </span>
              )
            ) : (
              <UserAvatar
                id={msg.sender_id}
                label={displayLabel}
                avatar={resolvedSender?.avatar ?? (isOwnUser ? localAvatarFallback : undefined)}
                source={
                  resolvedSender?.avatar
                    ? source
                    : isOwnUser && localAvatarFallback
                      ? undefined
                      : source
                }
                senderSource={msg.sender_source}
                size="md"
              />
            )
          ) : (
            clock && (
              <time
                dateTime={new Date(msg.at).toISOString()}
                title={fullTime}
                className="text-muted-foreground/70 mt-0.5 font-mono text-[10px] leading-4 opacity-0 transition-opacity select-none group-hover/msg:opacity-100"
              >
                {clock}
              </time>
            )
          )}
        </div>

        {/* Message content column */}
        <div className="min-w-0 flex-1">
          {!grouped && (
            <div className="mb-0.5 flex items-baseline gap-2">
              {isOwnUser ? (
                <span className={cn("text-[13px] leading-5 font-semibold", accent.text)}>
                  {displayLabel}
                </span>
              ) : (
                <button
                  type="button"
                  className={cn("text-[13px] leading-5 font-semibold hover:underline", accent.text)}
                  title={`Click to tag @${replyHandle}`}
                  onClick={() => onInsertMentionHandle(replyHandle)}
                >
                  {displayLabel}
                </button>
              )}
              {isAgent && displayLabel.toLowerCase() !== msgHandle.toLowerCase() && (
                <span className="text-muted-foreground/70 font-mono text-[11px] leading-4">
                  @{msgHandle}
                </span>
              )}
              {isOwnUser && displayLabel.toLowerCase() !== "you" && (
                <span className="text-muted-foreground/65 text-[10px] font-medium">you</span>
              )}
              {clock && (
                <time
                  dateTime={new Date(msg.at).toISOString()}
                  title={fullTime}
                  className={cn(
                    "text-muted-foreground/70 ml-auto shrink-0 font-mono text-[11px] leading-4 transition-opacity select-none",
                    !isPending && "group-focus-within/msg:opacity-0 group-hover/msg:opacity-0",
                  )}
                >
                  {clock}
                </time>
              )}
            </div>
          )}

          {/* Quiet clickable reply quote */}
          {msg.reply_to && (
            <button
              type="button"
              data-slot="messenger-reply-quote"
              onClick={() => onScrollToMessage(msg.reply_to!.id)}
              className="border-muted-foreground/30 hover:bg-foreground/[0.04] mb-1 flex w-fit max-w-full flex-col rounded-r border-l-2 py-0.5 pr-2 pl-2 text-left transition-colors"
            >
              <span className="text-muted-foreground truncate text-[11px] leading-3.5 font-medium">
                {replySenderLabel}
              </span>
              <span className="text-muted-foreground/70 line-clamp-1 text-[11.5px] leading-4">
                {replyPreviewText(formatMessengerPreview(msg.reply_to.text))}
              </span>
            </button>
          )}

          {/* Message body */}
          <div className={cn(isInFlight && "opacity-75")}>
            {sticker ? (
              <MessengerStickerView sticker={sticker} />
            ) : standaloneGif ? (
              <ChatGifPlayer
                url={resolveMarkdownImageSrc(
                  standaloneGif.url,
                  isOwnUser ? source : effectiveAgentSource,
                )}
                rawUrl={standaloneGif.url}
                title={standaloneGif.title}
                surface="messenger"
                standalone
              />
            ) : emojiOnly ? (
              <p data-slot="messenger-jumboji" className="my-0.5 text-4xl leading-snug select-text">
                {msg.text.trim()}
              </p>
            ) : hasText ? (
              <div className="text-foreground text-[14px] leading-[1.45] [&_img]:max-h-96 [&_img]:rounded-xl [&_img]:border [&_img]:border-border/40">
                <ChatMarkdown
                  source={isOwnUser ? source : effectiveAgentSource}
                  allowSnippets={isAgent}
                  gifSurface="messenger"
                  mentions={markdownMentions}
                  onMentionClick={onInsertMentionHandle}
                  onSendMessage={isAgent ? onSnippetSend : undefined}
                  onUpdateModelContext={isAgent ? onUpdateModelContext : undefined}
                >
                  {msg.text}
                </ChatMarkdown>
              </div>
            ) : null}
            {hasAttachments && (
              <MessengerAttachments attachments={msg.attachments} source={source} />
            )}
          </div>

          {isInFlight && (
            <p
              data-slot="messenger-delivery-status"
              className="text-muted-foreground/80 mt-0.5 inline-flex items-center gap-1 text-[11px] select-none"
            >
              {deliveryStatus === "sending" ? (
                <>
                  <LoaderCircle
                    aria-hidden="true"
                    strokeWidth={1.5}
                    className="size-3 shrink-0 motion-safe:animate-spin"
                  />
                  <span>Sending…</span>
                </>
              ) : (
                <>
                  <Clock aria-hidden="true" strokeWidth={1.5} className="size-3 shrink-0" />
                  <span>Queued</span>
                </>
              )}
            </p>
          )}

          {isFailed && (
            <div
              role="alert"
              data-slot="messenger-delivery-failed"
              className="mt-1 flex flex-wrap items-center gap-2 text-xs"
            >
              <span className="text-destructive inline-flex items-center gap-1">
                <AlertCircle aria-hidden="true" strokeWidth={1.5} className="size-3.5 shrink-0" />
                <span>{deliveryError || "Message could not be sent."}</span>
              </span>
              {onRetryPending && (
                <button
                  type="button"
                  data-slot="messenger-retry-pending"
                  className="text-foreground hover:bg-accent inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors"
                  onClick={() => onRetryPending(msg.id)}
                >
                  <RotateCw aria-hidden="true" strokeWidth={1.5} className="size-3" />
                  <span>Retry</span>
                </button>
              )}
              {onDismissPending && (
                <button
                  type="button"
                  data-slot="messenger-dismiss-pending"
                  className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors"
                  onClick={() => onDismissPending(msg.id)}
                >
                  <X aria-hidden="true" strokeWidth={1.5} className="size-3" />
                  <span>Dismiss</span>
                </button>
              )}
            </div>
          )}

          {msg.edited_at && (
            <span
              data-slot="messenger-message-edited"
              title={`Edited ${formatFullTimestamp(msg.edited_at)}`}
              className="text-muted-foreground/70 mt-0.5 inline-block text-[10px] italic select-none"
            >
              edited
            </span>
          )}
          {msg.reactions && msg.reactions.length > 0 && (
            <div
              data-slot="messenger-reactions"
              className="mt-1.5 flex flex-wrap items-center gap-1"
            >
              {msg.reactions.map((reaction) => {
                const viewerLower = (effectiveViewerId || (source ? "" : "local"))
                  .trim()
                  .toLowerCase();
                const reactedByMe =
                  Boolean(viewerLower) &&
                  reaction.users.some(
                    (u) => !isAgentReactorId(u) && u.trim().toLowerCase() === viewerLower,
                  );
                const reactedByAgent = hasAgentReactor(reaction.users);
                const reactorNames = reaction.users
                  .map((userId) => {
                    const parsedAgent = parseAgentReactorId(userId);
                    if (parsedAgent) {
                      const agentParticipant = participants.find(
                        (p) =>
                          p.kind === "agent" &&
                          p.id.trim().toLowerCase() === parsedAgent.id.toLowerCase() &&
                          (p.source?.trim().toLowerCase() ?? "") ===
                            (parsedAgent.source?.toLowerCase() ?? ""),
                      );
                      const agentMetaMatch = agentsByKey.get(
                        agentRunningKey(parsedAgent.id, parsedAgent.source ?? source),
                      );
                      const agentName =
                        agentParticipant?.label ||
                        agentMetaMatch?.displayName ||
                        agentMetaMatch?.name ||
                        parsedAgent.id;
                      return formatAgentReactorLabel(parsedAgent, agentName);
                    }
                    const lower = userId.trim().toLowerCase();
                    if (viewerLower && lower === viewerLower) return "You";
                    const profile = profilesById.get(lower);
                    const participant = participants.find(
                      (p) => p.kind === "user" && p.id.trim().toLowerCase() === lower,
                    );
                    return resolveUserDisplay(userId, participant?.label || userId, profile)
                      .displayName;
                  })
                  .join(", ");
                return (
                  <button
                    key={reaction.emoji}
                    type="button"
                    data-slot="messenger-reaction-pill"
                    data-reacted={reactedByMe ? "true" : undefined}
                    data-agent-reacted={reactedByAgent ? "true" : undefined}
                    aria-pressed={reactedByMe}
                    aria-label={`${reaction.emoji} ${reaction.users.length} (${reactorNames})`}
                    title={reactorNames}
                    className={cn(
                      "focus-visible:ring-ring inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs leading-none transition-colors outline-none focus-visible:ring-2",
                      reactedByMe
                        ? "border-brand/50 bg-brand/12 text-foreground hover:bg-brand/18"
                        : "border-border/70 bg-muted/40 text-muted-foreground hover:bg-muted/80 hover:text-foreground",
                    )}
                    onClick={() => onToggleReaction(msg.id, reaction.emoji)}
                  >
                    <span aria-hidden="true" className="text-[13px] leading-none">
                      {reaction.emoji}
                    </span>
                    {reactedByAgent && (
                      <Bot
                        aria-hidden="true"
                        strokeWidth={1.5}
                        className="text-muted-foreground size-3 shrink-0"
                      />
                    )}
                    <span className="text-[11px] font-medium tabular-nums">
                      {reaction.users.length}
                    </span>
                  </button>
                );
              })}
              <button
                type="button"
                aria-label="Add reaction"
                title="Add reaction"
                className="border-border/60 text-muted-foreground hover:bg-muted/80 hover:text-foreground focus-visible:ring-ring inline-flex size-6 items-center justify-center rounded-full border opacity-0 transition-opacity outline-none group-focus-within/msg:opacity-100 group-hover/msg:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 pointer-coarse:opacity-100"
                onClick={() => onSetReactingMessageId((cur) => (cur === msg.id ? null : msg.id))}
              >
                <SmilePlus aria-hidden="true" className="size-3.5" />
              </button>
            </div>
          )}
        </div>

        {/* Floating hover action toolbar (zero layout height at rest; omitted for unsent pending items) */}
        {!isPending && (
          <div
            data-slot="messenger-message-actions"
            className={cn(
              "bg-popover/95 border-border/80 absolute top-1 right-2.5 z-10 flex items-center gap-0.5 rounded-lg border px-1 py-0.5 text-[11px] shadow-sm backdrop-blur-sm transition-opacity",
              isReacting
                ? "pointer-events-auto z-30 opacity-100"
                : "pointer-events-none opacity-0 group-focus-within/msg:pointer-events-auto group-focus-within/msg:opacity-100 group-hover/msg:pointer-events-auto group-hover/msg:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
            )}
          >
            <div className="relative">
              <button
                type="button"
                title="Add reaction"
                aria-label="Add reaction"
                aria-expanded={isReacting}
                data-slot="messenger-react-trigger"
                className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-6 items-center justify-center rounded transition-colors"
                onClick={() => onSetReactingMessageId((cur) => (cur === msg.id ? null : msg.id))}
              >
                <SmilePlus aria-hidden="true" className="size-3.5" />
              </button>
              {isReacting && (
                <MessageReactionPicker
                  placement={index < 2 ? "bottom" : "top"}
                  activeEmojis={
                    new Set(
                      (msg.reactions ?? [])
                        .filter((r) => {
                          const viewerLower = (effectiveViewerId || (source ? "" : "local"))
                            .trim()
                            .toLowerCase();
                          return (
                            Boolean(viewerLower) &&
                            r.users.some(
                              (u) => !isAgentReactorId(u) && u.trim().toLowerCase() === viewerLower,
                            )
                          );
                        })
                        .map((r) => r.emoji),
                    )
                  }
                  onSelect={(emoji) => onToggleReaction(msg.id, emoji)}
                  onClose={() => onSetReactingMessageId((cur) => (cur === msg.id ? null : cur))}
                />
              )}
            </div>
            <button
              type="button"
              title="Reply"
              aria-label="Reply to message"
              className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-1 rounded px-1.5 transition-colors"
              onClick={() => onStartReplyTo(msg)}
            >
              <Reply aria-hidden="true" className="size-3" />
              <span className="hidden sm:inline">Reply</span>
            </button>
            {isOwnUser && !sticker && (
              <button
                type="button"
                title="Edit message"
                aria-label="Edit message"
                className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-1 rounded px-1.5 transition-colors"
                onClick={() => onStartEditMessage(msg)}
              >
                <Pencil aria-hidden="true" className="size-3" />
                <span className="hidden sm:inline">Edit</span>
              </button>
            )}
            {hasText && (
              <button
                type="button"
                title="Copy message"
                aria-label="Copy message"
                className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-6 items-center justify-center rounded transition-colors"
                onClick={() => {
                  void copyText(msg.text);
                  onFlashCopied(`copy:${msg.id}`);
                }}
              >
                {copiedAction === "copy" ? (
                  <Check aria-hidden="true" className="size-3 text-emerald-500" />
                ) : (
                  <Copy aria-hidden="true" className="size-3" />
                )}
              </button>
            )}
            <button
              type="button"
              title="Copy link to message"
              aria-label="Copy link to message"
              className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-6 items-center justify-center rounded transition-colors"
              onClick={() => {
                void copyText(msgLink);
                onFlashCopied(`link:${msg.id}`);
              }}
            >
              {copiedAction === "link" ? (
                <Check aria-hidden="true" className="size-3 text-emerald-500" />
              ) : (
                <Link2 aria-hidden="true" className="size-3" />
              )}
            </button>
            {!isOwnUser && (
              <button
                type="button"
                title={`Mention @${replyHandle}`}
                aria-label={`Mention @${replyHandle}`}
                className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex size-6 items-center justify-center rounded transition-colors"
                onClick={() => onInsertMentionHandle(replyHandle)}
              >
                <AtSign aria-hidden="true" className="size-3" />
              </button>
            )}
            {isAgent && msg.run_id && (
              <button
                type="button"
                title="Copy ADI chat reference"
                aria-label="Copy ADI chat reference"
                className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-1 rounded px-1.5 transition-colors"
                onClick={() => {
                  void copyAdiRef({
                    kind: "chat",
                    agent: msg.sender_id,
                    runId: msg.run_id!,
                    ...(effectiveAgentSource ? { source: effectiveAgentSource } : {}),
                    label: `${msg.sender_label} · ${roomDisplayTitle}`,
                  });
                  onFlashCopied(`ref:${msg.id}`);
                }}
              >
                {copiedAction === "ref" ? (
                  <Check aria-hidden="true" className="size-3 text-emerald-500" />
                ) : (
                  <Copy aria-hidden="true" className="size-3 opacity-75" />
                )}
                <span>Ref</span>
              </button>
            )}
            {traceHref && (
              <Link
                to={traceHref}
                title="Open agent trace"
                className="text-muted-foreground hover:bg-accent hover:text-foreground inline-flex h-6 items-center gap-0.5 rounded px-1.5 transition-colors"
              >
                <span>Trace</span>
                <ArrowUpRight aria-hidden="true" className="size-3" />
              </Link>
            )}
          </div>
        )}
      </article>
    </div>
  );
});
