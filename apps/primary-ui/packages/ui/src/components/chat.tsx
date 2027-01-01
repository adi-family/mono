import * as React from "react";
import { ArrowDown, ArrowUp, ChevronDown, Clock3 } from "lucide-react";
import { cva } from "class-variance-authority";

import { cn } from "../lib/cn";
import { Button } from "./button";

type ChatThreadDirection = "top-to-bottom" | "bottom-to-top";

type ChatThreadProps = React.ComponentProps<"div"> & {
  /** Pass messages oldest first; bottom-to-top displays the latest message at the top. */
  direction?: ChatThreadDirection;
  /** Follow new content while the reader remains close to the latest message. */
  autoScroll?: boolean;
  label?: string;
  scrollToLatestLabel?: string;
  /**
   * Sizes the message column, e.g. `mx-auto w-full max-w-4xl`. The scroll area keeps the thread's
   * full width, so the margins beside a narrower column scroll it too.
   */
  contentClassName?: string;
};

function ChatThread({
  direction = "top-to-bottom",
  autoScroll = true,
  label = "Conversation",
  scrollToLatestLabel = "Jump to latest",
  "aria-live": ariaLive = "polite",
  contentClassName,
  children,
  className,
  ...props
}: ChatThreadProps) {
  const viewportRef = React.useRef<HTMLDivElement>(null);
  const contentRef = React.useRef<HTMLDivElement>(null);
  const followingRef = React.useRef(true);
  const lastScrollTopRef = React.useRef(0);
  const previousDirectionRef = React.useRef(direction);
  const pendingDirectionFollowRef = React.useRef(false);
  const readingAnchorRef = React.useRef<{ element: Element; offset: number } | null>(null);
  const [awayFromLatest, setAwayFromLatest] = React.useState(false);
  const newestAtTop = direction === "bottom-to-top";
  const orderedChildren = React.Children.toArray(children);
  if (newestAtTop) orderedChildren.reverse();

  const rememberReadingAnchor = React.useCallback(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!newestAtTop || !viewport || !content || viewport.clientHeight === 0) return;

    const viewportTop = viewport.getBoundingClientRect().top + viewport.clientTop;
    const viewportBottom = viewportTop + viewport.clientHeight;
    const visibleChild = Array.from(content.children).find((child) => {
      const rect = child.getBoundingClientRect();
      return rect.bottom > viewportTop && rect.top < viewportBottom;
    });
    readingAnchorRef.current = visibleChild
      ? { element: visibleChild, offset: visibleChild.getBoundingClientRect().top - viewportTop }
      : null;
  }, [newestAtTop]);

  const updatePosition = React.useCallback(() => {
    if (previousDirectionRef.current !== direction) {
      previousDirectionRef.current = direction;
      followingRef.current = true;
      pendingDirectionFollowRef.current = true;
      readingAnchorRef.current = null;
    }
    const viewport = viewportRef.current;
    // Hidden threads must retain the reader's position until they have a size again.
    if (!viewport || viewport.clientHeight === 0) return;

    if (pendingDirectionFollowRef.current || (autoScroll && followingRef.current)) {
      viewport.scrollTo({ top: newestAtTop ? 0 : viewport.scrollHeight, behavior: "instant" });
      pendingDirectionFollowRef.current = false;
    } else if (newestAtTop) {
      const anchor = readingAnchorRef.current;
      if (anchor && contentRef.current?.contains(anchor.element)) {
        // Newest messages are prepended in this direction. Keep the visible message at
        // its previous offset, including when a newer response grows while streaming.
        const viewportTop = viewport.getBoundingClientRect().top + viewport.clientTop;
        const offsetChange =
          anchor.element.getBoundingClientRect().top - viewportTop - anchor.offset;
        if (Math.abs(offsetChange) > 0.5) {
          viewport.scrollTo({ top: viewport.scrollTop + offsetChange, behavior: "instant" });
        }
      }
    }
    const nearLatest = newestAtTop
      ? viewport.scrollTop <= 64
      : viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 64;
    lastScrollTopRef.current = viewport.scrollTop;
    followingRef.current = nearLatest;
    setAwayFromLatest(!nearLatest);
    rememberReadingAnchor();
  }, [autoScroll, direction, newestAtTop, rememberReadingAnchor]);

  React.useLayoutEffect(() => {
    updatePosition();
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(updatePosition);
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [updatePosition]);

  // Also handles direct child updates in environments without ResizeObserver.
  React.useLayoutEffect(() => {
    updatePosition();
  }, [children, updatePosition]);

  function handleScroll() {
    const viewport = viewportRef.current;
    if (!viewport || viewport.clientHeight === 0) return;
    const nearLatest = newestAtTop
      ? viewport.scrollTop <= 64
      : viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 64;
    const previousScrollTop = lastScrollTopRef.current;
    const movedAway = newestAtTop
      ? viewport.scrollTop > previousScrollTop
      : viewport.scrollTop < previousScrollTop;
    if (nearLatest) {
      followingRef.current = true;
    } else if (!autoScroll || movedAway) {
      followingRef.current = false;
    }
    // A scroll event queued by our previous positioning can arrive after content grows.
    // Only movement away from the latest message should cancel automatic following.
    lastScrollTopRef.current = viewport.scrollTop;
    setAwayFromLatest(!followingRef.current);
    // A queued scroll event without movement must not replace an anchor captured
    // before a resize that is still waiting for its ResizeObserver callback.
    if (viewport.scrollTop !== previousScrollTop) rememberReadingAnchor();
  }

  function jumpToLatest() {
    const viewport = viewportRef.current;
    if (!viewport) return;
    followingRef.current = true;
    // Immediate positioning avoids motion even when the host uses scroll-smooth.
    viewport.scrollTo({ top: newestAtTop ? 0 : viewport.scrollHeight, behavior: "instant" });
    lastScrollTopRef.current = viewport.scrollTop;
    setAwayFromLatest(false);
    rememberReadingAnchor();
    viewport.focus({ preventScroll: true });
  }

  return (
    <div
      data-slot="chat-thread"
      data-direction={direction}
      className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", className)}
      {...props}
    >
      <div
        ref={viewportRef}
        data-slot="chat-thread-viewport"
        role="log"
        aria-label={label}
        aria-live={ariaLive}
        aria-relevant="additions text"
        aria-atomic="false"
        tabIndex={0}
        onScroll={handleScroll}
        className={cn(
          "focus-visible:ring-ring/50 min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-inset",
          newestAtTop && "[overflow-anchor:none]",
        )}
      >
        <div
          ref={contentRef}
          data-slot="chat-thread-content"
          className={cn("flex min-w-0 flex-col gap-6 p-3 sm:p-4", contentClassName)}
        >
          {orderedChildren}
        </div>
      </div>
      {awayFromLatest && (
        // Laid out like the message column, so the control stays at that column's edge.
        <div
          className={cn(
            "pointer-events-none absolute inset-x-0 flex justify-end px-4",
            newestAtTop ? "top-3" : "bottom-3",
            contentClassName,
          )}
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-slot="chat-thread-jump"
            className="pointer-events-auto shadow-sm"
            onClick={jumpToLatest}
          >
            {newestAtTop ? (
              <ArrowUp className="size-3.5" aria-hidden="true" />
            ) : (
              <ArrowDown className="size-3.5" aria-hidden="true" />
            )}
            {scrollToLatestLabel}
          </Button>
        </div>
      )}
    </div>
  );
}

type ChatMessageFrom = "user" | "assistant" | "system";

const chatMessageVariants = cva("group/chat-message flex min-w-0 gap-3 text-sm", {
  variants: {
    from: {
      user: "flex-row-reverse self-end",
      assistant: "self-start",
      system: "w-full justify-center self-center text-muted-foreground",
    },
  },
});

type ChatMessageProps = React.ComponentProps<"article"> & { from: ChatMessageFrom };

function ChatMessage({ from, className, ...props }: ChatMessageProps) {
  return (
    <article
      data-slot="chat-message"
      data-from={from}
      className={cn(chatMessageVariants({ from }), "max-w-[90%]", className)}
      {...props}
    />
  );
}

function ChatMessageAvatar({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="chat-message-avatar"
      className={cn(
        "bg-muted text-muted-foreground flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-full text-xs font-medium [&_svg]:size-4",
        className,
      )}
      {...props}
    />
  );
}

function ChatMessageContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="chat-message-content"
      className={cn(
        "min-w-0 leading-relaxed whitespace-pre-wrap wrap-anywhere group-data-[from=user]/chat-message:rounded-2xl group-data-[from=user]/chat-message:bg-muted group-data-[from=user]/chat-message:px-3 group-data-[from=user]/chat-message:py-3 group-data-[from=user]/chat-message:text-foreground sm:group-data-[from=user]/chat-message:px-4 group-data-[from=system]/chat-message:py-1 group-data-[from=system]/chat-message:text-center group-data-[from=system]/chat-message:text-xs",
        className,
      )}
      {...props}
    />
  );
}

function ChatMessageMeta({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="chat-message-meta"
      className={cn(
        "text-muted-foreground mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs group-data-[from=user]/chat-message:justify-end",
        className,
      )}
      {...props}
    />
  );
}

function ChatMessageActions({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="chat-message-actions"
      className={cn(
        "mt-1.5 flex flex-wrap items-center gap-1 group-data-[from=user]/chat-message:justify-end",
        className,
      )}
      {...props}
    />
  );
}

type ChatTypingIndicatorProps = React.ComponentProps<"div"> & { label?: string };

function ChatTypingIndicator({
  label = "Assistant is typing",
  className,
  ...props
}: ChatTypingIndicatorProps) {
  return (
    <div
      data-slot="chat-typing-indicator"
      role="status"
      className={cn("text-muted-foreground inline-flex items-center gap-1 py-1", className)}
      {...props}
    >
      <span className="sr-only">{label}</span>
      <span
        aria-hidden="true"
        className="bg-current size-1.5 rounded-full motion-safe:animate-pulse"
      />
      <span
        aria-hidden="true"
        className="bg-current size-1.5 rounded-full motion-safe:animate-pulse [animation-delay:150ms]"
      />
      <span
        aria-hidden="true"
        className="bg-current size-1.5 rounded-full motion-safe:animate-pulse [animation-delay:300ms]"
      />
    </div>
  );
}

const rowCancelClass = "h-6 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground";

/** Enough of a row's text to tell its Cancel button from its neighbours'. */
function excerpt(text: string): string {
  const flat = text.trim().replace(/\s+/g, " ");
  return flat.length > 60 ? `${flat.slice(0, 60)}…` : flat;
}

type ChatWaitingItem = {
  id: string;
  label: string;
  /** Optional shorter label shown in the collapsed summary bar. */
  summaryLabel?: string;
  /** Optional concise secondary description shown when expanded. */
  detail?: string;
  /** Optional concise activity badge shown beside the row headline (e.g. latest tool or status). */
  badge?: string;
  /** Optional concise metadata (timer, schedule, event) shown when expanded. */
  meta?: string;
  /** Optional interactive element shown as the row headline (e.g. link to a child agent run). */
  action?: React.ReactNode;
};

type ChatWaitingStatusProps = Omit<React.ComponentProps<"details">, "children"> & {
  items: readonly ChatWaitingItem[];
  /** Adds a Cancel button to every task in the expanded list. */
  onCancel?: (id: string) => void;
  /** Tasks whose cancellation is still in flight. */
  cancellingIds?: readonly string[];
};

function ChatWaitingStatus({
  items,
  onCancel,
  cancellingIds = [],
  className,
  ...props
}: ChatWaitingStatusProps) {
  if (!items.length) return null;
  return (
    <details
      data-slot="chat-waiting-status"
      aria-label="Waiting status"
      className={cn(
        "group/waiting text-muted-foreground min-w-0 rounded-md bg-foreground/5 text-xs",
        className,
      )}
      {...props}
    >
      <summary className="focus-visible:ring-ring flex min-w-0 cursor-pointer list-none items-center gap-2 rounded-md px-3 py-2 outline-none focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
        <Clock3 aria-hidden="true" strokeWidth={1.5} className="size-3.5 shrink-0" />
        <span className="text-foreground/85 shrink-0 whitespace-nowrap font-medium">
          Waiting on {items.length} {items.length === 1 ? "task" : "tasks"}
        </span>
        <span className="min-w-0 flex-1 truncate group-open/waiting:hidden">
          {items[0].summaryLabel ?? items[0].label}
        </span>
        <ChevronDown
          aria-hidden="true"
          strokeWidth={1.5}
          className="ml-auto size-3.5 shrink-0 group-open/waiting:rotate-180"
        />
      </summary>
      <ul
        className={cn(
          "border-border/50 max-h-48 space-y-1 overflow-y-auto border-t py-1.5 pl-1.5",
          onCancel ? "pr-1.5" : "pr-3",
        )}
      >
        {items.map((item) => {
          const content = (
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                {item.action ?? (
                  <span title={item.label} className="text-foreground/90 min-w-0 truncate pl-1.5">
                    {item.label}
                  </span>
                )}
                {item.badge && (
                  <span
                    data-slot="chat-waiting-action"
                    title={item.badge}
                    className="bg-foreground/[0.07] text-foreground/75 inline-flex max-w-28 shrink-0 items-center rounded-full px-2 py-0.5 text-[11px] leading-4 sm:max-w-40"
                  >
                    <span className="truncate">{item.badge}</span>
                  </span>
                )}
                {item.meta && (
                  <span
                    data-slot="chat-waiting-timer"
                    className="text-muted-foreground shrink-0 whitespace-nowrap text-[11px] tabular-nums"
                  >
                    {item.meta}
                  </span>
                )}
              </div>
              {item.detail && (
                <p className="text-muted-foreground mt-0.5 line-clamp-2 pl-1.5 wrap-anywhere">
                  {item.detail}
                </p>
              )}
            </div>
          );

          return onCancel ? (
            <li
              key={item.id}
              className={cn("flex min-w-0 gap-2", item.detail ? "items-start" : "items-center")}
            >
              {content}
              <Button
                data-slot="chat-waiting-cancel"
                data-plain="true"
                type="button"
                size="sm"
                variant="ghost"
                className={rowCancelClass}
                aria-label={`Cancel waiting: ${excerpt(item.label)}`}
                disabled={cancellingIds.includes(item.id)}
                disabledReason="This task is being cancelled."
                onClick={() => onCancel(item.id)}
              >
                Cancel
              </Button>
            </li>
          ) : (
            <li key={item.id} className="min-w-0">
              {content}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

type ChatQueuedMessageProps = React.ComponentProps<"details"> & {
  text: string;
  label?: string;
  /** Adds a Cancel button beside the row. */
  onCancel?: () => void;
  /** The cancellation is still in flight. */
  cancelling?: boolean;
};

function ChatQueuedMessage({
  text,
  label = "Queued",
  onCancel,
  cancelling = false,
  children,
  className,
  ...props
}: ChatQueuedMessageProps) {
  return (
    // The button sits beside the details, never inside its summary: a summary is itself a control.
    <div
      data-slot="chat-queued-row"
      className={cn(
        "text-muted-foreground flex min-w-0 items-start rounded-md bg-foreground/5 text-xs",
        className,
      )}
    >
      <details data-slot="chat-queued-message" className="min-w-0 flex-1" {...props}>
        <summary className="focus-visible:ring-ring flex min-w-0 cursor-pointer list-none items-center gap-2 rounded-md px-3 py-2 outline-none focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
          <Clock3 aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="shrink-0 font-medium">{label}</span>
          <span className="min-w-0 flex-1 truncate">{text || "Image attachment"}</span>
        </summary>
        <div className="max-h-48 overflow-y-auto px-3 pb-3 whitespace-pre-wrap wrap-anywhere">
          {text}
          {children}
        </div>
      </details>
      {onCancel && (
        <Button
          data-slot="chat-queued-cancel"
          type="button"
          size="sm"
          variant="ghost"
          className={cn(rowCancelClass, "m-1")}
          aria-label={`Cancel queued message: ${excerpt(text) || "Image attachment"}`}
          disabled={cancelling}
          disabledReason="This message is being cancelled."
          onClick={onCancel}
        >
          Cancel
        </Button>
      )}
    </div>
  );
}

type ChatQueueProps = React.ComponentProps<"div"> & {
  /** How many messages are waiting. The group renders nothing at zero, and a caption from two. */
  count: number;
  /** Replaces the default caption; `null` removes it. */
  caption?: React.ReactNode;
};

/**
 * The messages still waiting to be sent, as one group.
 * Queued messages are delivered together, so from two rows up the group says so.
 */
function ChatQueue({ count, caption, children, className, ...props }: ChatQueueProps) {
  if (count <= 0) return null;
  const shown = caption === undefined ? `${count} messages will be sent together` : caption;
  return (
    <div
      data-slot="chat-queue"
      role="group"
      aria-label="Queued messages"
      className={cn("space-y-1", className)}
      {...props}
    >
      {count > 1 && shown !== null && (
        <p data-slot="chat-queue-caption" className="text-muted-foreground px-1 text-xs">
          {shown}
        </p>
      )}
      {children}
    </div>
  );
}

export {
  ChatWaitingStatus,
  type ChatWaitingItem,
  type ChatWaitingStatusProps,
  ChatQueue,
  type ChatQueueProps,
  ChatQueuedMessage,
  type ChatQueuedMessageProps,
  ChatThread,
  ChatMessage,
  ChatMessageAvatar,
  ChatMessageContent,
  ChatMessageMeta,
  ChatMessageActions,
  ChatTypingIndicator,
  type ChatThreadProps,
  type ChatThreadDirection,
  type ChatMessageProps,
  type ChatMessageFrom,
  type ChatTypingIndicatorProps,
};
