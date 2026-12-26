import { useEffect, useMemo, useRef, useState } from "react";
import { Bell, BellOff, Check, CheckCheck, Clock, Send, Settings2, X } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { Button, cn } from "@design-system/ui";

import { conversationAge } from "../lib/app-chat-sidebar";
import { notificationKey, type NotificationItem } from "../lib/notifications-api";
import { useNotifications } from "../lib/notifications-context";
import { useFocusTrap } from "../lib/focus";

type InboxTab = "attention" | "all";

const MUTE_PRESETS: ReadonlyArray<{ label: string; ms: number }> = [
  { label: "30 minutes", ms: 30 * 60 * 1000 },
  { label: "1 hour", ms: 60 * 60 * 1000 },
  { label: "4 hours", ms: 4 * 60 * 60 * 1000 },
];

function msUntilTomorrowMorning(): number {
  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  return Math.max(60 * 60 * 1000, tomorrow.getTime() - now.getTime());
}

function formatMutedUntil(until: number): string {
  const date = new Date(until);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return sameDay ? `Muted until ${time}` : `Muted until tomorrow ${time}`;
}

function dotClass(item: NotificationItem): string {
  if (item.read) return "bg-muted-foreground/35";
  if (item.tier === "error") return "bg-destructive";
  if (item.tier === "blocking") return "bg-amber-500";
  return "bg-emerald-500";
}

function InlineQuickAnswer({
  item,
  onAnswer,
}: {
  item: NotificationItem;
  onAnswer: (replies: string[]) => Promise<void>;
}) {
  const ask = item.ask;
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!ask || ask.questions.length !== 1) return null;
  const question = ask.questions[0];
  if (!question || question.multi_select) return null;

  async function sendReply(value: string) {
    const trimmed = value.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onAnswer([trimmed]);
      setDraft("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send answer.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="mt-2 space-y-1.5"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {question.options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {question.options.slice(0, 4).map((opt) => (
            <button
              key={opt.label}
              type="button"
              disabled={submitting}
              onClick={() => void sendReply(opt.label)}
              title={opt.description || opt.label}
              className="border-border bg-muted/60 hover:bg-muted text-foreground focus-visible:ring-ring cursor-pointer rounded-md border px-2 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 disabled:opacity-50"
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}
      <form
        className="flex items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void sendReply(draft);
        }}
      >
        <input
          type="text"
          value={draft}
          disabled={submitting}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Reply directly…"
          aria-label={`Reply to ${item.agent ?? "agent"}`}
          className="border-border bg-background/80 text-foreground placeholder:text-muted-foreground focus-visible:ring-ring h-7 min-w-0 flex-1 rounded-md border px-2 text-xs outline-none focus-visible:ring-2"
        />
        <button
          type="submit"
          disabled={submitting || !draft.trim()}
          aria-label="Send reply"
          className="bg-brand text-brand-foreground hover:bg-brand/90 focus-visible:ring-ring flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Send className="size-3" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </form>
      {error && <p className="text-destructive text-[11px]">{error}</p>}
    </div>
  );
}

export function NotificationsInbox() {
  const {
    items,
    unreadCount,
    attentionCount,
    settings,
    isMuted,
    mutedUntil,
    permission,
    inboxOpen,
    setInboxOpen,
    toggleInbox,
    markRead,
    markUnread,
    dismiss,
    snooze,
    markAllRead,
    setMutedFor,
    answerNotification,
    requestPermission,
  } = useNotifications();
  const navigate = useNavigate();

  const [tab, setTab] = useState<InboxTab>("attention");
  const [muteMenuOpen, setMuteMenuOpen] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [now, setNow] = useState(Date.now);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const navigatingAwayRef = useRef(false);

  useFocusTrap(dialogRef, inboxOpen, {
    restoreFocusTo: triggerRef,
    shouldRestoreFocus: () => !navigatingAwayRef.current,
  });

  const hasUnreadError = useMemo(
    () => items.some((i) => !i.read && !i.snoozed_until && i.tier === "error"),
    [items],
  );

  const visibleItems = useMemo(() => {
    const active = items.filter((item) => !item.snoozed_until);
    if (tab === "attention") {
      return active.filter(
        (item) =>
          (item.tier === "blocking" || item.tier === "error") && (!item.read || !item.resolved),
      );
    }
    return active;
  }, [items, tab]);

  // If opening on "Needs attention" with nothing needing attention, fall back smoothly to "All".
  useEffect(() => {
    if (!inboxOpen) {
      setMuteMenuOpen(false);
      return;
    }
    navigatingAwayRef.current = false;
    setNow(Date.now());
    setSelectedIndex(0);
    if (attentionCount === 0 && items.some((i) => !i.snoozed_until)) {
      setTab("all");
    } else if (attentionCount > 0) {
      setTab("attention");
    }
    // Only auto-pick the initial tab when opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inboxOpen]);

  // Close on outside click or Escape.
  useEffect(() => {
    if (!inboxOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setInboxOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isInput =
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (event.key === "Escape") {
        event.preventDefault();
        if (muteMenuOpen) {
          setMuteMenuOpen(false);
          return;
        }
        setInboxOpen(false);
        return;
      }
      if (isInput || visibleItems.length === 0) return;
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelectedIndex((idx) => Math.min(visibleItems.length - 1, idx + 1));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelectedIndex((idx) => Math.max(0, idx - 1));
      } else if (event.key === "Enter") {
        const current = visibleItems[selectedIndex];
        if (current) {
          event.preventDefault();
          void openItem(current);
        }
      } else if (event.key === "e") {
        const current = visibleItems[selectedIndex];
        if (current) {
          event.preventDefault();
          void dismiss(current);
        }
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [inboxOpen, muteMenuOpen, visibleItems, selectedIndex, dismiss, setInboxOpen]);

  async function openItem(item: NotificationItem) {
    navigatingAwayRef.current = true;
    setInboxOpen(false);
    navigate(item.href);
    if (!item.read) {
      try {
        await markRead(item);
      } catch {
        // Non-blocking.
      }
    }
  }

  const badgeLabel = attentionCount
    ? `Notifications (${attentionCount} needing attention)`
    : unreadCount
      ? `Notifications (${unreadCount} unread)`
      : "Notifications";

  return (
    <div ref={containerRef} className="relative flex items-center">
      <Button
        ref={triggerRef}
        type="button"
        variant="ghost"
        size="sm"
        data-slot="topbar-notifications-trigger"
        aria-label={badgeLabel}
        aria-expanded={inboxOpen}
        aria-haspopup="dialog"
        title={`${badgeLabel} (⌘⇧N)`}
        onClick={toggleInbox}
        className={cn(
          "border-border bg-card/70 text-muted-foreground hover:border-foreground/25 hover:bg-card hover:text-foreground relative h-7 gap-1.5 rounded-md border px-2 text-xs",
          inboxOpen && "bg-accent text-foreground border-foreground/25",
        )}
      >
        {isMuted ? (
          <BellOff aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
        ) : (
          <Bell aria-hidden="true" strokeWidth={1.5} className="size-3.5" />
        )}
        {!isMuted && attentionCount > 0 ? (
          <span
            data-slot="notifications-attention-badge"
            className="text-foreground inline-flex items-center gap-1 text-[11px] font-medium tabular-nums"
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 rounded-full",
                hasUnreadError ? "bg-destructive" : "bg-amber-500",
              )}
            />
            {attentionCount}
          </span>
        ) : !isMuted && unreadCount > 0 ? (
          <span
            data-slot="notifications-unread-dot"
            aria-hidden="true"
            className="bg-emerald-500 size-1.5 rounded-full"
          />
        ) : null}
      </Button>

      {inboxOpen && (
        <div
          ref={dialogRef}
          role="dialog"
          aria-label="Notifications inbox"
          data-slot="notifications-inbox"
          className="bg-popover/95 text-popover-foreground border-border fixed inset-x-3 top-12 z-50 flex max-h-[min(34rem,calc(100vh-5rem))] flex-col overflow-hidden rounded-xl border shadow-2xl backdrop-blur-md sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:mt-1.5 sm:w-[25rem]"
        >
          {/* Header */}
          <div className="border-border flex items-center justify-between gap-2 border-b px-3.5 py-2.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold tracking-tight">Notifications</h2>
                {isMuted && mutedUntil && (
                  <button
                    type="button"
                    onClick={() => void setMutedFor(null)}
                    title="Click to unmute"
                    className="bg-muted text-muted-foreground hover:text-foreground cursor-pointer rounded-full px-2 py-0.5 text-[11px] transition-colors"
                  >
                    {formatMutedUntil(mutedUntil)} · Unmute
                  </button>
                )}
              </div>
            </div>
            <div className="relative flex shrink-0 items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label={isMuted ? "Do Not Disturb active" : "Mute notifications"}
                title={isMuted ? "Do Not Disturb options" : "Mute notifications (Do Not Disturb)"}
                onClick={() => setMuteMenuOpen((open) => !open)}
              >
                <BellOff
                  strokeWidth={1.5}
                  className={cn("size-3.5", isMuted && "text-amber-500")}
                  aria-hidden="true"
                />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label="Mark all read"
                title="Mark all read"
                disabled={unreadCount === 0}
                disabledReason="All notifications are already read."
                onClick={() => void markAllRead()}
              >
                <CheckCheck strokeWidth={1.5} className="size-3.5" aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7"
                aria-label="Notification settings"
                title="Notification settings"
                onClick={() => {
                  setInboxOpen(false);
                  navigate("/settings/notifications");
                }}
              >
                <Settings2 strokeWidth={1.5} className="size-3.5" aria-hidden="true" />
              </Button>

              {muteMenuOpen && (
                <div
                  role="menu"
                  className="bg-popover border-border absolute top-full right-0 z-20 mt-1 w-44 rounded-lg border p-1 shadow-lg"
                >
                  <div className="text-muted-foreground px-2 py-1 text-[11px]">
                    Pause desktop &amp; chime
                  </div>
                  {MUTE_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMuteMenuOpen(false);
                        void setMutedFor(preset.ms);
                      }}
                      className="hover:bg-accent text-foreground flex w-full cursor-pointer items-center rounded-md px-2 py-1.5 text-left text-xs transition-colors"
                    >
                      {preset.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMuteMenuOpen(false);
                      void setMutedFor(msUntilTomorrowMorning());
                    }}
                    className="hover:bg-accent text-foreground flex w-full cursor-pointer items-center rounded-md px-2 py-1.5 text-left text-xs transition-colors"
                  >
                    Until tomorrow morning
                  </button>
                  {isMuted && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMuteMenuOpen(false);
                        void setMutedFor(null);
                      }}
                      className="border-border hover:bg-accent text-foreground mt-1 flex w-full cursor-pointer items-center border-t px-2 pt-1.5 pb-1 text-left text-xs font-medium transition-colors"
                    >
                      Resume notifications
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Filter segmented control */}
          <div className="border-border flex items-center justify-between gap-2 border-b px-3.5 py-2">
            <div
              role="tablist"
              aria-label="Filter notifications"
              className="bg-muted inline-flex items-center rounded-lg p-0.5 text-xs"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === "attention"}
                onClick={() => {
                  setTab("attention");
                  setSelectedIndex(0);
                }}
                className={cn(
                  "cursor-pointer rounded-md px-2.5 py-1 transition-colors",
                  tab === "attention"
                    ? "bg-background text-foreground font-medium shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                Needs attention
                {attentionCount > 0 && (
                  <span className="text-muted-foreground ml-1.5 tabular-nums">
                    {attentionCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "all"}
                onClick={() => {
                  setTab("all");
                  setSelectedIndex(0);
                }}
                className={cn(
                  "cursor-pointer rounded-md px-2.5 py-1 transition-colors",
                  tab === "all"
                    ? "bg-background text-foreground font-medium shadow-xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                All
                {unreadCount > 0 && (
                  <span className="text-muted-foreground ml-1.5 tabular-nums">{unreadCount}</span>
                )}
              </button>
            </div>
            <span className="text-muted-foreground hidden text-[11px] sm:inline">
              ↑↓ navigate · ↵ open · e dismiss
            </span>
          </div>

          {/* One-line permission notice if desktop alerts are enabled but not yet granted */}
          {settings.desktop_enabled && permission === "default" && (
            <div className="border-border bg-muted/30 flex items-center justify-between gap-2 border-b px-3.5 py-2 text-xs">
              <span className="text-muted-foreground">
                <strong className="text-foreground font-medium">Desktop alerts</strong> aren’t
                allowed in this browser yet.
              </span>
              <button
                type="button"
                onClick={() => void requestPermission()}
                className="text-foreground hover:underline shrink-0 cursor-pointer font-medium"
              >
                Enable
              </button>
            </div>
          )}

          {/* Feed */}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {visibleItems.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 px-6 py-10 text-center">
                <Bell
                  strokeWidth={1.5}
                  className="text-muted-foreground/60 size-5"
                  aria-hidden="true"
                />
                <p className="text-muted-foreground text-xs">
                  {tab === "attention"
                    ? "Nothing needs your attention right now."
                    : "You’re all caught up."}
                </p>
              </div>
            ) : (
              <ul className="divide-border divide-y" role="list">
                {visibleItems.map((item, idx) => {
                  const key = notificationKey(item);
                  const selected = idx === selectedIndex;
                  return (
                    <li
                      key={key}
                      data-slot="notification-row"
                      data-kind={item.kind}
                      onMouseEnter={() => setSelectedIndex(idx)}
                      onClick={() => void openItem(item)}
                      className={cn(
                        "group relative cursor-pointer px-3.5 py-2.5 transition-colors",
                        selected ? "bg-accent/60" : "hover:bg-accent/40",
                      )}
                    >
                      <div className="flex items-start gap-2.5">
                        <span
                          aria-hidden="true"
                          className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", dotClass(item))}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline justify-between gap-2">
                            <span
                              className={cn(
                                "min-w-0 truncate text-[13px] leading-snug",
                                item.read
                                  ? "text-muted-foreground font-normal"
                                  : "text-foreground font-medium",
                              )}
                            >
                              {item.title}
                            </span>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <time
                                className="text-muted-foreground text-[11px] tabular-nums"
                                dateTime={new Date(item.created_at).toISOString()}
                              >
                                {conversationAge(item.created_at, now)}
                              </time>
                            </div>
                          </div>

                          {item.body && (
                            <p className="text-muted-foreground mt-0.5 line-clamp-2 text-xs leading-relaxed">
                              {item.body}
                            </p>
                          )}

                          <div className="mt-1 flex items-center justify-between gap-2">
                            <span className="text-muted-foreground/80 truncate text-[11px]">
                              {item.category === "tagged_in_chats"
                                ? "Tagged in chat"
                                : item.conversation_title || "Started by me"}
                            </span>
                            <div
                              className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100"
                              onClick={(event) => event.stopPropagation()}
                            >
                              <button
                                type="button"
                                aria-label={item.read ? "Mark unread" : "Mark read"}
                                title={item.read ? "Mark unread" : "Mark read"}
                                onClick={() => void (item.read ? markUnread(item) : markRead(item))}
                                className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground flex size-6 cursor-pointer items-center justify-center rounded"
                              >
                                <Check strokeWidth={1.5} className="size-3.5" aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                aria-label="Snooze 15 minutes"
                                title="Snooze 15 minutes"
                                onClick={() => void snooze(item, 15 * 60 * 1000)}
                                className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground flex size-6 cursor-pointer items-center justify-center rounded"
                              >
                                <Clock strokeWidth={1.5} className="size-3.5" aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                aria-label="Dismiss notification"
                                title="Dismiss (e)"
                                onClick={() => void dismiss(item)}
                                className="text-muted-foreground hover:bg-foreground/10 hover:text-foreground flex size-6 cursor-pointer items-center justify-center rounded"
                              >
                                <X strokeWidth={1.5} className="size-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          </div>

                          {item.kind === "need_answer" && item.ask && (
                            <InlineQuickAnswer
                              item={item}
                              onAnswer={(replies) => answerNotification(item, replies)}
                            />
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
