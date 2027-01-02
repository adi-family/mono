import { memo, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  ArrowLeft,
  Bot,
  Check,
  Eye,
  EyeOff,
  Link2,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Square,
  Trash2,
  User,
  UserCircle,
  UserPlus,
  Users,
  X,
} from "lucide-react";

import { Button, cn } from "@design-system/ui";

import { AgentAvatar } from "../AgentAvatar";
import { UserAvatar } from "../UserAvatar";
import { CallButton } from "../call/CallButton";
import type { Agent } from "../../lib/app-chat";
import { copyText } from "../../lib/copy-text";
import {
  agentRunningKey,
  participantKey,
  participantMentionHandle,
  resolveDirectUserChat,
  type CustomChatParticipant,
  type CustomChatPendingQuestion,
  type CustomChatRoom,
} from "../../lib/custom-chats";
import {
  getFocusableElements,
  handleRovingFocusKeyDown,
  scheduleFocusFrame,
} from "../../lib/focus";
import { setSettingsSource } from "../../lib/settings-source";
import { CustomChatParticipantsDrawer } from "./CustomChatParticipantsDrawer";
import type { CandidateParticipantItem } from "./useCustomChatParticipants";

const MENU_ITEM_CLASS =
  "hover:bg-accent focus:bg-accent flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-xs outline-none disabled:opacity-50";

export const CustomChatHeader = memo(function CustomChatHeader({
  room,
  source,
  roomDisplayTitle,
  roomPath,
  roomUrl,
  callRoomKey,
  directUserInfo,
  directUserOnline,
  agentsByKey,
  runningAgents,
  pendingQuestionByAgentKey,
  canStopAny,
  stopping,
  savingMeta,
  isFetchingRoom,
  copiedKey,
  managingParticipants,
  participantSearch,
  candidateParticipants,
  currentParticipantKeys,
  fleetUsersStatus,
  onSetManagingParticipants,
  onParticipantSearchChange,
  onToggleParticipant,
  onInsertMentionHandle,
  onStopRunningAgents,
  onSaveTitle,
  onCopyLink,
  onRefreshRoom,
  onToggleHidden,
  onDeleteRoom,
}: {
  room: CustomChatRoom;
  source?: string;
  roomDisplayTitle: string;
  roomPath: string;
  roomUrl: string;
  callRoomKey: string;
  directUserInfo: ReturnType<typeof resolveDirectUserChat>;
  directUserOnline: boolean;
  agentsByKey: ReadonlyMap<string, Agent>;
  runningAgents: readonly string[];
  pendingQuestionByAgentKey: ReadonlyMap<string, CustomChatPendingQuestion>;
  canStopAny: boolean;
  stopping: boolean;
  savingMeta: boolean;
  isFetchingRoom: boolean;
  copiedKey: string | null;
  managingParticipants: boolean;
  participantSearch: string;
  candidateParticipants: readonly CandidateParticipantItem[];
  currentParticipantKeys: ReadonlySet<string>;
  fleetUsersStatus: {
    isPending: boolean;
    allError: boolean;
    firstError: unknown;
    refetchAll: () => void;
  };
  onSetManagingParticipants: (next: boolean | ((prev: boolean) => boolean)) => void;
  onParticipantSearchChange: (next: string) => void;
  onToggleParticipant: (participant: CustomChatParticipant) => void;
  onInsertMentionHandle: (handle: string) => void;
  onStopRunningAgents: () => void;
  onSaveTitle: (nextTitle: string) => void;
  onCopyLink: (key: string) => void;
  onRefreshRoom: () => void;
  onToggleHidden: () => void;
  onDeleteRoom: () => void;
}) {
  const navigate = useNavigate();

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);

  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const actionsButtonRef = useRef<HTMLButtonElement>(null);
  const actionsMenuPanelRef = useRef<HTMLDivElement>(null);
  const membersButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setEditingTitle(false);
    setTitleDraft("");
    setConfirmDelete(false);
    setActionsMenuOpen(false);
  }, [room.id, source]);

  useEffect(() => {
    if (!actionsMenuOpen) return;
    const cancelFrame = scheduleFocusFrame(() => {
      const panel = actionsMenuPanelRef.current;
      if (!panel) return;
      const first =
        panel.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)') ??
        getFocusableElements(panel)[0];
      first?.focus({ preventScroll: true });
    });
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !actionsMenuRef.current?.contains(event.target)) {
        setActionsMenuOpen(false);
        setConfirmDelete(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setActionsMenuOpen(false);
        setConfirmDelete(false);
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
  }, [actionsMenuOpen, confirmDelete]);

  const roomAgents = room.participants.filter((p) => p.kind === "agent");
  const isDirectUserChat = Boolean(directUserInfo);
  const directUser = directUserInfo?.participant;

  const headerSubtitle = isDirectUserChat
    ? directUserOnline
      ? "Online"
      : `@${directUserInfo?.username || directUser?.id || ""}`
    : [
        `${room.participants.length} ${room.participants.length === 1 ? "member" : "members"}`,
        runningAgents.length > 0
          ? `${runningAgents.map((a) => `@${a}`).join(", ")} thinking…`
          : null,
      ]
        .filter(Boolean)
        .join(" · ");

  return (
    <header className="border-border/70 shrink-0 border-b px-3 py-2.5 sm:px-4">
      <div className="flex min-w-0 items-center gap-3">
        <Button asChild variant="ghost" size="icon" className="shrink-0 md:hidden">
          <Link to="/chats" aria-label="Back to chats">
            <ArrowLeft aria-hidden="true" className="size-5" />
          </Link>
        </Button>

        {room.participants.length === 1 &&
        room.participants[0]?.kind === "agent" &&
        agentsByKey.get(
          agentRunningKey(room.participants[0].id, room.participants[0].source ?? source),
        ) ? (
          <AgentAvatar
            avatar={
              agentsByKey.get(
                agentRunningKey(room.participants[0].id, room.participants[0].source ?? source),
              )?.avatar
            }
            source={room.participants[0].source ?? source}
            size="sm"
          />
        ) : directUser && directUserInfo ? (
          <UserAvatar
            id={directUser.id}
            label={directUserInfo.displayName}
            avatar={directUserInfo.avatar}
            source={source}
            senderSource={directUserInfo.senderSource}
            size="md"
            online={directUserOnline}
          />
        ) : (
          <span className="border-border/70 bg-foreground/8 flex size-9 shrink-0 items-center justify-center rounded-full border text-sky-500 dark:text-sky-400">
            {room.participants.length === 1 && room.participants[0]?.kind === "agent" ? (
              <Bot aria-hidden="true" className="size-4.5" />
            ) : (
              <Users aria-hidden="true" className="size-4.5" />
            )}
          </span>
        )}

        <div className="min-w-0 flex-1">
          {editingTitle ? (
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                setEditingTitle(false);
                onSaveTitle(titleDraft);
              }}
            >
              <input
                type="text"
                autoFocus
                value={titleDraft}
                placeholder="Leave empty to use participant names"
                onChange={(event) => setTitleDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setEditingTitle(false);
                }}
                className="border-input bg-background focus-visible:ring-ring h-7 min-w-0 flex-1 rounded-md border px-2 text-sm font-semibold outline-none focus-visible:ring-2"
              />
              <Button type="submit" size="icon" variant="ghost" className="size-7">
                <Check aria-hidden="true" className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="size-7"
                onClick={() => setEditingTitle(false)}
              >
                <X aria-hidden="true" className="size-3.5" />
              </Button>
            </form>
          ) : (
            <div className="flex items-center gap-1.5">
              <h1 className="truncate text-[14px] leading-5 font-semibold">{roomDisplayTitle}</h1>
            </div>
          )}
          <p className="text-muted-foreground mt-0.5 truncate text-xs leading-4">
            {headerSubtitle}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {canStopAny && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1.5 px-2.5 text-xs"
              disabled={stopping}
              disabledReason="Stopping running agents."
              onClick={onStopRunningAgents}
            >
              <Square aria-hidden="true" className="size-3 fill-current" />
              <span>{stopping ? "Stopping…" : "Stop"}</span>
            </Button>
          )}

          <CallButton
            roomKey={callRoomKey}
            source={source}
            title={roomDisplayTitle}
            href={roomPath}
          />

          <Button
            ref={membersButtonRef}
            type="button"
            variant={managingParticipants ? "secondary" : "ghost"}
            size="sm"
            className="h-8 gap-1.5 px-2.5 text-xs"
            aria-expanded={managingParticipants}
            onClick={() => {
              onSetManagingParticipants((v) => !v);
              setActionsMenuOpen(false);
              setConfirmDelete(false);
            }}
          >
            <UserPlus aria-hidden="true" className="size-3.5" />
            <span className="hidden sm:inline">Members</span>
          </Button>

          <div ref={actionsMenuRef} className="relative">
            <Button
              ref={actionsButtonRef}
              type="button"
              variant={actionsMenuOpen ? "secondary" : "ghost"}
              size="icon"
              className="text-muted-foreground hover:text-foreground size-8"
              aria-label="Chat options"
              title="Chat options"
              aria-haspopup="menu"
              aria-expanded={actionsMenuOpen}
              onClick={() => {
                setActionsMenuOpen((open) => !open);
                setConfirmDelete(false);
              }}
            >
              <MoreHorizontal aria-hidden="true" className="size-4" />
            </Button>

            {actionsMenuOpen && (
              <div
                ref={actionsMenuPanelRef}
                role={confirmDelete ? "dialog" : "menu"}
                aria-label="Chat options"
                className="bg-popover text-popover-foreground border-border absolute top-full right-0 z-40 mt-1 w-48 rounded-lg border p-1 shadow-lg"
                onKeyDown={(event) => {
                  const panel = actionsMenuPanelRef.current;
                  if (!panel) return;
                  if (event.key === "Tab") {
                    if (confirmDelete) {
                      const items = getFocusableElements(panel);
                      if (items.length > 0) {
                        const current = items.indexOf(document.activeElement as HTMLElement);
                        const next =
                          (current + (event.shiftKey ? -1 : 1) + items.length) % items.length;
                        event.preventDefault();
                        items[next]?.focus({ preventScroll: true });
                      }
                    } else {
                      setActionsMenuOpen(false);
                      setConfirmDelete(false);
                    }
                    return;
                  }
                  if (!confirmDelete) {
                    const items = Array.from(
                      panel.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)'),
                    );
                    handleRovingFocusKeyDown(event, items, { orientation: "vertical" });
                  }
                }}
              >
                {confirmDelete ? (
                  <div className="space-y-2 p-2">
                    <p className="text-xs font-medium">Delete this chat?</p>
                    <p className="text-muted-foreground text-[11px]">
                      Removes the room and its message history.
                    </p>
                    <div className="flex justify-end gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => setConfirmDelete(false)}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        variant="destructive"
                        size="sm"
                        className="h-7 px-2 text-xs"
                        disabled={savingMeta}
                        disabledReason="Deleting custom chat."
                        onClick={onDeleteRoom}
                      >
                        Delete
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className={MENU_ITEM_CLASS}
                      onClick={() => {
                        setActionsMenuOpen(false);
                        setSettingsSource(source);
                        navigate("/settings/profile");
                      }}
                    >
                      <UserCircle aria-hidden="true" className="size-3.5" />
                      Edit my profile
                    </button>
                    {!isDirectUserChat && (
                      <button
                        type="button"
                        role="menuitem"
                        className={MENU_ITEM_CLASS}
                        onClick={() => {
                          setTitleDraft(room.title);
                          setEditingTitle(true);
                          setActionsMenuOpen(false);
                        }}
                      >
                        <Pencil aria-hidden="true" className="size-3.5" />
                        Rename chat
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      className={MENU_ITEM_CLASS}
                      onClick={() => {
                        void copyText(roomUrl);
                        onCopyLink("room-link");
                        setActionsMenuOpen(false);
                      }}
                    >
                      {copiedKey === "room-link" ? (
                        <Check aria-hidden="true" className="size-3.5 text-emerald-500" />
                      ) : (
                        <Link2 aria-hidden="true" className="size-3.5" />
                      )}
                      Copy chat link
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={isFetchingRoom}
                      className={MENU_ITEM_CLASS}
                      onClick={() => {
                        onRefreshRoom();
                        setActionsMenuOpen(false);
                      }}
                    >
                      <RefreshCw
                        aria-hidden="true"
                        className={cn("size-3.5", isFetchingRoom && "motion-safe:animate-spin")}
                      />
                      Refresh messages
                    </button>
                    <div className="bg-border my-1 h-px" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      disabled={savingMeta}
                      className={MENU_ITEM_CLASS}
                      onClick={() => {
                        setActionsMenuOpen(false);
                        onToggleHidden();
                      }}
                    >
                      {room.hidden ? (
                        <Eye aria-hidden="true" className="size-3.5" />
                      ) : (
                        <EyeOff aria-hidden="true" className="size-3.5" />
                      )}
                      {room.hidden ? "Unhide chat" : "Hide chat"}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className={cn(
                        MENU_ITEM_CLASS,
                        "text-destructive hover:text-destructive focus:text-destructive",
                      )}
                      onClick={() => setConfirmDelete(true)}
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                      Delete chat
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Participant pills (only shown for multi-participant rooms or rooms with agents) */}
      {(room.participants.length > 1 || roomAgents.length > 0) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {room.participants.map((p) => {
            const isAgent = p.kind === "agent";
            const runKey = agentRunningKey(p.id, p.source);
            const handle = participantMentionHandle(p, room.participants);
            const isRunning = isAgent && runningAgents.includes(runKey);
            const pendingQ = isAgent
              ? pendingQuestionByAgentKey.get(runKey.toLowerCase())
              : undefined;
            return (
              <button
                key={participantKey(p)}
                type="button"
                title={`Click to mention @${handle}`}
                className="bg-foreground/[0.05] text-muted-foreground hover:bg-foreground/[0.09] hover:text-foreground inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors"
                onClick={() => onInsertMentionHandle(handle)}
              >
                {isAgent ? (
                  <Bot aria-hidden="true" className="size-3 shrink-0 opacity-80" />
                ) : (
                  <User aria-hidden="true" className="size-3 shrink-0 opacity-80" />
                )}
                <span>{p.label || p.id}</span>
                {p.source && (
                  <span className="text-muted-foreground text-[10px] font-normal">
                    · {p.source}
                  </span>
                )}
                {pendingQ ? (
                  <span
                    title={pendingQ.headline || "Waiting for your input"}
                    className="size-1.5 rounded-full bg-orange-500"
                  />
                ) : (
                  isRunning && <span className="size-1.5 animate-pulse rounded-full bg-amber-500" />
                )}
              </button>
            );
          })}
          {roomAgents.length > 1 && (
            <button
              type="button"
              className="bg-foreground/[0.04] text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors"
              onClick={() => onInsertMentionHandle("all")}
            >
              @all
            </button>
          )}
        </div>
      )}

      {/* Inline member editor drawer */}
      {managingParticipants && (
        <CustomChatParticipantsDrawer
          room={room}
          source={source}
          participantSearch={participantSearch}
          onParticipantSearchChange={onParticipantSearchChange}
          candidateParticipants={candidateParticipants}
          currentParticipantKeys={currentParticipantKeys}
          savingMeta={savingMeta}
          fleetUsersStatus={fleetUsersStatus}
          membersButtonRef={membersButtonRef}
          onToggleParticipant={onToggleParticipant}
          onClose={() => onSetManagingParticipants(false)}
        />
      )}
    </header>
  );
});
