import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Bell,
  BellOff,
  BellRing,
  Check,
  Copy,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Settings,
  SlidersHorizontal,
  Square,
} from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { Button, useStateWithDeps } from "@design-system/ui";

import { copyAdiRef, formatAdiRef, type ChatAdiRef } from "../../lib/adi-refs";
import { agentHref } from "../../lib/agents";
import type { Agent, ConversationRef } from "../../lib/app-chat";
import { useExpertMode } from "../../lib/expert-mode";
import { handleRovingFocusKeyDown, scheduleFocusFrame } from "../../lib/focus";
import { useNotificationsOptional } from "../../lib/notifications-context";
import { setSettingsSource } from "../../lib/settings-source";
import { AgentAvatar } from "../AgentAvatar";
import { ChatTitle } from "../ChatTitle";

export interface ChatHeaderProps {
  selectionKey: string;
  title: string;
  active: ConversationRef | null;
  selected: Agent | undefined;
  activeAgent: Agent | undefined;
  starred: boolean;
  startedByMe?: boolean;
  running: boolean;
  isStopping: boolean;
  onRename: (conversation: ConversationRef, title: string) => Promise<void>;
  onStar: (conversation: ConversationRef, starred: boolean) => Promise<void>;
  onStop: () => void;
  onOpenTools?: () => void;
}

const MENU_ITEM_CLASS =
  "hover:bg-accent focus:bg-accent flex w-full cursor-pointer items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs outline-none disabled:cursor-not-allowed disabled:opacity-50";

export function ChatHeader({
  selectionKey,
  title,
  active,
  selected,
  activeAgent,
  starred,
  startedByMe = false,
  running,
  isStopping,
  onRename,
  onStar,
  onStop,
  onOpenTools,
}: ChatHeaderProps) {
  const navigate = useNavigate();
  const notifications = useNotificationsOptional();
  const expertMode = useExpertMode();
  const [menuOpen, setMenuOpen] = useStateWithDeps(() => false, [selectionKey]);
  const [editingTitle, setEditingTitle] = useStateWithDeps(() => false, [selectionKey]);
  const [pinning, setPinning] = useState(false);
  const [actionError, setActionError] = useStateWithDeps(
    () => "",
    [active?.agent, active?.runId, active?.source],
  );
  const [copiedId, setCopiedId] = useStateWithDeps(
    () => "",
    [active?.agent, active?.runId, active?.source],
  );

  const pinInFlightRef = useRef(false);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const actionsButtonRef = useRef<HTMLButtonElement>(null);
  const actionsMenuPanelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!copiedId) return;
    const timer = window.setTimeout(() => setCopiedId(""), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedId]);

  useEffect(() => {
    if (!menuOpen) return;
    const cancelFrame = scheduleFocusFrame(() => {
      const panel = actionsMenuPanelRef.current;
      if (!panel) return;
      const first = panel.querySelector<HTMLElement>(
        '[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)',
      );
      first?.focus({ preventScroll: true });
    });
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !actionsMenuRef.current?.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        actionsButtonRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelFrame();
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const chatRef: ChatAdiRef | null = active
    ? {
        kind: "chat",
        agent: active.agent,
        runId: active.runId,
        ...(active.source ? { source: active.source } : {}),
        ...(title ? { label: title } : {}),
      }
    : null;

  async function handleCopyRef() {
    if (!active || !chatRef) return;
    setMenuOpen(false);
    setActionError("");
    const ok = await copyAdiRef(chatRef);
    if (ok) {
      setCopiedId(active.runId);
    } else {
      setCopiedId("");
      setActionError("Could not copy the chat reference. Try again.");
    }
  }

  async function handleTogglePin() {
    if (!active || pinInFlightRef.current) return;
    setMenuOpen(false);
    pinInFlightRef.current = true;
    setPinning(true);
    setActionError("");
    try {
      await onStar(active, !starred);
    } catch (cause) {
      setActionError(
        cause instanceof Error ? cause.message : "Could not update this chat. Try again.",
      );
    } finally {
      pinInFlightRef.current = false;
      setPinning(false);
    }
  }

  const threadNotif =
    active && notifications
      ? notifications.getThreadNotificationState(
          active.agent,
          active.runId,
          active.source,
          startedByMe,
        )
      : null;

  return (
    <header className="flex min-w-0 shrink-0 items-center justify-between gap-3 border-b px-3 py-2 sm:px-4">
      <Button asChild variant="ghost" size="icon" className="shrink-0 md:hidden">
        <Link to="/chats" aria-label="Back to chats">
          <ArrowLeft aria-hidden="true" className="size-5" />
        </Link>
      </Button>
      {(active || selected) && (
        <AgentAvatar
          avatar={activeAgent?.avatar}
          source={active ? active.source : selected?.source}
          size="md"
        />
      )}
      <div className="min-w-0 flex-1">
        <ChatTitle
          key={selectionKey}
          title={title}
          conversation={active}
          onRename={onRename}
          editing={editingTitle}
          onEditingChange={setEditingTitle}
          returnFocusRef={actionsButtonRef}
        />
        {active ? (
          <p className="text-muted-foreground mt-0.5 truncate text-xs">{active.agent}</p>
        ) : (
          selected && <p className="text-muted-foreground mt-0.5 truncate text-xs">New thread</p>
        )}
        <span role="status" className="sr-only">
          {copiedId && copiedId === active?.runId ? "Chat reference copied" : ""}
        </span>
        {actionError && (
          <p role="alert" className="text-destructive mt-0.5 text-xs">
            {actionError}
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {expertMode.enabled && active && onOpenTools && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Conversation tools (goals, review, tokens, prompt, timeline, terminal)"
            title="Conversation tools (goals, review, tokens, prompt, timeline, terminal)"
            data-slot="chat-open-tools"
            onClick={onOpenTools}
          >
            <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          </Button>
        )}
        {active && running && (
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-label="Stop response"
            disabled={isStopping}
            disabledReason="The response is being stopped."
            onClick={onStop}
          >
            {isStopping ? (
              <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <Square className="size-3 fill-current" aria-hidden="true" />
            )}
          </Button>
        )}
        {active && (
          <div ref={actionsMenuRef} className="relative">
            <Button
              ref={actionsButtonRef}
              type="button"
              size="icon"
              variant={menuOpen ? "secondary" : "ghost"}
              className="text-muted-foreground hover:text-foreground size-8"
              data-slot="chat-options-trigger"
              aria-label="Chat options"
              title="Chat options"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </Button>

            {menuOpen && (
              <div
                ref={actionsMenuPanelRef}
                role="menu"
                aria-label="Chat options"
                data-slot="chat-options-menu"
                className="bg-popover text-popover-foreground border-border absolute top-full right-0 z-40 mt-1 w-56 rounded-lg border p-1 shadow-lg"
                onKeyDown={(event) => {
                  const panel = actionsMenuPanelRef.current;
                  if (!panel) return;
                  if (event.key === "Tab") {
                    setMenuOpen(false);
                    return;
                  }
                  const items = Array.from(
                    panel.querySelectorAll<HTMLElement>(
                      '[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled)',
                    ),
                  );
                  handleRovingFocusKeyDown(event, items, { orientation: "vertical" });
                }}
              >
                {chatRef && (
                  <button
                    type="button"
                    role="menuitem"
                    aria-label="Copy chat reference"
                    title={`Copy chat reference: ${formatAdiRef(chatRef)}`}
                    className={MENU_ITEM_CLASS}
                    onClick={() => void handleCopyRef()}
                  >
                    {copiedId === active.runId ? (
                      <Check aria-hidden="true" className="size-3.5 text-emerald-500" />
                    ) : (
                      <Copy aria-hidden="true" className="size-3.5" />
                    )}
                    Copy chat reference
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  aria-label={starred ? "Unpin chat" : "Pin chat"}
                  disabled={pinning}
                  className={MENU_ITEM_CLASS}
                  onClick={() => void handleTogglePin()}
                >
                  {starred ? (
                    <PinOff aria-hidden="true" className="size-3.5" />
                  ) : (
                    <Pin aria-hidden="true" className="size-3.5 rotate-45" />
                  )}
                  {starred ? "Unpin chat" : "Pin chat"}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  aria-label="Rename chat"
                  className={MENU_ITEM_CLASS}
                  onClick={() => {
                    setMenuOpen(false);
                    setEditingTitle(true);
                  }}
                >
                  <Pencil aria-hidden="true" className="size-3.5" />
                  Rename chat
                </button>
                <div className="bg-border my-1 h-px" role="separator" />
                {notifications && threadNotif && (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={threadNotif.enabled}
                    data-slot="chat-notify-bell"
                    data-notification-state={threadNotif.reason}
                    title={
                      threadNotif.reason === "started_by_me"
                        ? "Notifications on (started by you) — click to mute this chat"
                        : threadNotif.reason === "watched"
                          ? "Watching this chat — click to turn off"
                          : threadNotif.reason === "muted"
                            ? "Notifications muted for this chat — click to unmute"
                            : "Notifications off — click to watch this chat"
                    }
                    className={MENU_ITEM_CLASS}
                    onClick={() => {
                      setMenuOpen(false);
                      void notifications.toggleThreadNotifications(
                        active.agent,
                        active.runId,
                        active.source,
                        startedByMe,
                      );
                    }}
                  >
                    {threadNotif.enabled ? (
                      <BellRing className="text-brand size-3.5 shrink-0" aria-hidden="true" />
                    ) : threadNotif.reason === "muted" ? (
                      <BellOff
                        className="text-muted-foreground size-3.5 shrink-0"
                        aria-hidden="true"
                      />
                    ) : (
                      <Bell className="size-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span className="flex-1 truncate">Notifications</span>
                    <span className="text-muted-foreground text-[11px]">
                      {threadNotif.enabled
                        ? "On"
                        : threadNotif.reason === "muted"
                          ? "Muted"
                          : "Off"}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  aria-label="Agent settings"
                  className={MENU_ITEM_CLASS}
                  onClick={() => {
                    setMenuOpen(false);
                    setSettingsSource(active.source);
                    navigate(agentHref(active.agent));
                  }}
                >
                  <Settings aria-hidden="true" className="size-3.5 shrink-0" />
                  Agent settings
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </header>
  );
}
